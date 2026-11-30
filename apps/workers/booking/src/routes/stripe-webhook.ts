/**
 * Stripe webhook for the booking worker — WS-2 reconciliation.
 *
 * Mounted at root level (no auth: Stripe is authenticated by the signed
 * Stripe-Signature header against STRIPE_WEBHOOK_SECRET). Configure the
 * endpoint in the Stripe dashboard pointing at
 * https://pivot-parlor-booking.<account>.workers.dev/webhooks/stripe with the
 * events handled below (plus their Connect variants).
 *
 * Handled events:
 *   account.updated              → flip shops.stripe_connect_onboarded
 *   payment_intent.succeeded     → tx captured; ledger pending → transferred;
 *                                  stamp bw_booking_state.completed_at for the
 *                                  balance PI; a deposit that lands on a
 *                                  cancelled booking is refunded; a till QR
 *                                  sale paying a booking's balance completes
 *                                  the booking with it, or is voided and
 *                                  refunded when the booking closed first
 *   charge.refunded              → tx + ledger → refunded
 *   charge.dispute.created       → tx + ledger → disputed; one that arrives
 *                                  before payment_intent.succeeded is placed
 *                                  from the PI's metadata, and one that cannot
 *                                  be placed is refused (500) so Stripe retries
 *
 * Every event id is recorded in processed_stripe_events (INSERT OR IGNORE);
 * a redelivery is acknowledged without re-applying side effects.
 */
import { Hono } from "hono";
import { calculateCommissionPence } from "@repo/utils";
import { AuditWriteError } from "@repo/audit";
import type { Env } from "../types.js";
import { auditFor, auditRefused, statusOutcome, SYSTEM_ACTOR } from "../audit/context.js";
import {
  createRefund,
  getPaymentIntentMetadata,
  isStripeErrorCode,
  verifyStripeSignature,
} from "../lib/stripe.js";
import { voidSale } from "../lib/sale-void.js";
import {
  BOOKING_COMPLETABLE_SQL,
  bookingCompletable,
  completeBookingStatements,
} from "../lib/booking-sale.js";
import { runBookingSideEffects } from "../services/booking-side-effects.js";
import { reportError } from "../services/report-error.js";
import { sendReviewRequest } from "../services/review-request.js";

const r = new Hono<{ Bindings: Env }>();

/** A Stripe event id or type as recorded: Stripe's own identifier shape, or
 *  null, so a hashed 6-year column never holds anything else. Copied from the
 *  API worker's webhook (Plan 3 decision 3). */
const stripeToken = (v: unknown): string | null =>
  typeof v === "string" && /^[A-Za-z0-9_.-]{1,255}$/.test(v) ? v : null;

/** The shop a booking or sale belongs to, as stored. An id may have come from
 *  event metadata, so the audit entry only carries what these resolve. */
async function shopOfBooking(db: Env["DB"], id: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT shop_id FROM bookings WHERE id = ?")
    .bind(id)
    .first<{ shop_id: string }>();
  return row?.shop_id ?? null;
}

async function shopOfSale(db: Env["DB"], id: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT shop_id FROM sales WHERE id = ?")
    .bind(id)
    .first<{ shop_id: string }>();
  return row?.shop_id ?? null;
}

interface StripeEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

async function markTransactionsByStripeId(
  db: Env["DB"],
  stripeId: string,
  status: string,
): Promise<{ bookingId: string | null; saleId: string | null }> {
  // Returns the booking/sale of the affected transaction (for ledger updates).
  const tx = await db
    .prepare(
      "SELECT booking_id, sale_id FROM bw_transactions WHERE stripe_id = ? LIMIT 1",
    )
    .bind(stripeId)
    .first<{ booking_id: string | null; sale_id: string | null }>();
  // A dispute outranks a capture: Stripe can deliver payment_intent.succeeded
  // after charge.dispute.created, and that must not read as an ordinary paid
  // payment again.
  const keepDispute = status === "captured" ? " AND status != 'disputed'" : "";
  await db
    .prepare(`UPDATE bw_transactions SET status = ? WHERE stripe_id = ?${keepDispute}`)
    .bind(status, stripeId)
    .run();
  return { bookingId: tx?.booking_id ?? null, saleId: tx?.sale_id ?? null };
}

/**
 * Place a dispute whose PaymentIntent no stored row holds yet. A Checkout
 * payment (till QR sale, booking deposit) only learns its PI id when
 * payment_intent.succeeded is processed, and Stripe can deliver the dispute
 * first. The PI's own metadata, set when the payment was created, names the
 * sale or booking; its rows are marked disputed and pointed at the PI so the
 * late "succeeded" finds them and leaves them alone.
 *
 * Throws when Stripe cannot be asked, or when the payment names a sale or
 * booking the records do not hold: the handler answers 500 and Stripe sends
 * the dispute again. A payment that names neither is not this worker's
 * (the platform's setup fee, say): logged, then acknowledged.
 */
async function placeEarlyDispute(
  secret: string,
  db: Env["DB"],
  piId: string,
  eventId: string,
): Promise<{ bookingId: string | null; saleId: string | null }> {
  const metadata = await getPaymentIntentMetadata(secret, piId);
  const saleId = typeof metadata.saleId === "string" && metadata.saleId ? metadata.saleId : null;
  const bookingId =
    typeof metadata.bookingId === "string" && metadata.bookingId ? metadata.bookingId : null;
  if (saleId) {
    if (!(await shopOfSale(db, saleId))) {
      throw new Error("A dispute names a sale that is not in the records");
    }
    await db.batch([
      db
        .prepare(
          "UPDATE bw_transactions SET status = 'disputed', stripe_id = ? WHERE sale_id = ? AND type != 'refund'",
        )
        .bind(piId, saleId),
      db
        .prepare(
          "UPDATE sales SET stripe_payment_intent_id = ? WHERE id = ? AND stripe_payment_intent_id IS NULL",
        )
        .bind(piId, saleId),
    ]);
    return { saleId, bookingId: null };
  }
  if (bookingId) {
    if (!(await shopOfBooking(db, bookingId))) {
      throw new Error("A dispute names a booking that is not in the records");
    }
    if (metadata.type === "booking_deposit") {
      await db
        .prepare(
          "UPDATE bw_transactions SET status = 'disputed', stripe_id = ? WHERE booking_id = ? AND type = 'deposit' AND sale_id IS NULL",
        )
        .bind(piId, bookingId)
        .run();
    }
    return { saleId: null, bookingId };
  }
  reportError(
    "webhook.stripe_dispute_unplaced",
    new Error("A dispute names neither a sale nor a booking"),
    { eventId },
  );
  return { saleId: null, bookingId: null };
}

/**
 * Refund a deposit that settled on an already-cancelled booking. The debt was
 * recorded first, as a pending refund tx with no Stripe id, in the same batch
 * as the capture; this sends that refund and stamps its id on the record.
 * Every step is safe to repeat: on a Stripe failure it throws, the handler
 * answers 500, and Stripe's retry finds the same record and sends the same
 * refund under the same Idempotency-Key. Key and parameters match the staff
 * cancel's deposit refund, so the two paths can only ever produce one refund.
 * A charge Stripe says is already refunded counts as done: charge.refunded
 * reconciles it.
 */
async function refundOwedDeposit(
  secret: string,
  db: Env["DB"],
  bookingId: string,
  piId: string,
  details: Record<string, unknown>,
): Promise<void> {
  const owed = await db
    .prepare(
      `SELECT id, shop_id, amount_pence FROM bw_transactions
       WHERE booking_id = ? AND type = 'refund' AND sale_id IS NULL AND stripe_id IS NULL AND status = 'pending'
       LIMIT 1`,
    )
    .bind(bookingId)
    .first<{ id: string; shop_id: string; amount_pence: number }>();
  if (!owed) return;
  details.deposit_refund_owed = true;
  let refundId: string | null = null;
  try {
    const refund = await createRefund({
      secret,
      paymentIntentId: piId,
      amountPence: Number(owed.amount_pence),
      metadata: { shopId: owed.shop_id, bookingId, type: "deposit_refund" },
      idempotencyKey: `deposit-refund:${bookingId}`,
    });
    refundId = refund.id;
  } catch (err) {
    if (!isStripeErrorCode(err, "charge_already_refunded")) throw err;
  }
  if (refundId) {
    await db
      .prepare("UPDATE bw_transactions SET stripe_id = ? WHERE id = ? AND stripe_id IS NULL")
      .bind(refundId, owed.id)
      .run();
  }
  details.deposit_refunded = true;
}

/** Settle a sale (WS-3): status, PI id, ledger, and completion stamp. */
async function settleSale(
  db: Env["DB"],
  saleId: string,
  piId: string,
): Promise<{ flipped: boolean }> {
  // The audit's `before` comes from this guarded write (changes === 1 means it
  // was 'pending'), never from a separate pre-read (Ruling P13).
  const flip = await db
    .prepare(
      `UPDATE sales SET status = 'completed', stripe_payment_intent_id = ?,
         completed_at = COALESCE(completed_at, datetime('now'))
       WHERE id = ? AND status = 'pending'`,
    )
    .bind(piId, saleId)
    .run();
  // The sale's own money only: a pending refund tx and its negative ledger
  // reversal belong to a till refund awaiting charge.refunded, and a
  // redelivered payment_intent.succeeded must never mark them settled.
  await db
    .prepare(
      "UPDATE bw_transactions SET status = 'captured', stripe_id = ? WHERE sale_id = ? AND status = 'pending' AND type != 'refund'",
    )
    .bind(piId, saleId)
    .run();
  await db
    .prepare(
      "UPDATE bw_commission_ledger SET status = 'transferred' WHERE sale_id = ? AND status = 'pending' AND commission_amount_pence >= 0",
    )
    .bind(saleId)
    .run();
  return { flipped: (flip.meta?.changes ?? 0) === 1 };
}

/** A till QR sale taking a booking's balance, as stored, while still unpaid. */
interface PendingBookingSale {
  shop_id: string;
  booking_id: string;
  total_pence: number;
  deposit_credit_pence: number;
}

async function pendingBookingSale(db: Env["DB"], saleId: string): Promise<PendingBookingSale | null> {
  return db
    .prepare(
      `SELECT shop_id, booking_id, total_pence, deposit_credit_pence FROM sales
       WHERE id = ? AND booking_id IS NOT NULL AND status = 'pending' LIMIT 1`,
    )
    .bind(saleId)
    .first<PendingBookingSale>();
}

/**
 * Settle a till QR sale that pays a booking's balance (take payment on a
 * booking), deciding before anything is written.
 *
 * While the booking is still open, and the deposit the sale credited is
 * still captured, ONE batch settles the sale and completes the booking, so
 * the two can never disagree. Its first statement is the guard: it writes
 * NULL into the NOT NULL sales.status (migration 035), rolling the whole
 * batch back, unless the sale is still pending and BOOKING_COMPLETABLE_SQL
 * holds. That makes the completion's own guarded flip, second, certain to
 * change the booking; its changes are checked all the same.
 *
 * When the batch is refused, a fresh read says why. A sale that is no longer
 * pending was settled by another delivery of this payment, or voided before
 * the customer paid: nothing is done here (the caller's refundOwedSale
 * refunds only a voided sale). A booking that can no longer be completed
 * (cancelled, completed by hand or swept to no_show, or its credited deposit
 * refunded or disputed meanwhile) means the payment landed too late: the
 * sale goes pending -> voided with its stock put back, and the caller
 * refunds the payment in full. The booking and its deposit are left exactly
 * as the other action set them. Anything else is a real failure: rethrown,
 * so the handler answers 500 and Stripe sends the event again.
 */
async function settleBookingSale(
  db: Env["DB"],
  saleId: string,
  piId: string,
  sale: PendingBookingSale,
  details: Record<string, unknown>,
): Promise<{ flipped: boolean; voided: boolean }> {
  const requireCapturedDeposit = Number(sale.deposit_credit_pence) > 0;
  // The sale's own commission, as the till recorded it on the ledger.
  const ledger = await db
    .prepare(
      "SELECT commission_amount_pence FROM bw_commission_ledger WHERE sale_id = ? AND shop_id = ? AND commission_amount_pence >= 0 LIMIT 1",
    )
    .bind(saleId, sale.shop_id)
    .first<{ commission_amount_pence: number }>();
  const completion = completeBookingStatements(db, {
    shopId: sale.shop_id,
    bookingId: sale.booking_id,
    totalPence: Number(sale.total_pence),
    commissionPence: Number(ledger?.commission_amount_pence ?? 0),
    nowIso: new Date().toISOString(),
    requireCapturedDeposit,
  });
  try {
    const results = await db.batch([
      db
        .prepare(
          `UPDATE sales SET status = CASE
             WHEN status = 'pending' AND EXISTS (SELECT 1 FROM bookings WHERE ${BOOKING_COMPLETABLE_SQL})
             THEN 'completed' ELSE NULL END,
             stripe_payment_intent_id = ?4,
             completed_at = COALESCE(completed_at, datetime('now'))
           WHERE id = ?5 AND shop_id = ?2`,
        )
        .bind(sale.booking_id, sale.shop_id, requireCapturedDeposit ? 1 : 0, piId, saleId),
      completion[0]!,
      // As settleSale: the sale's own money only, never a refund in flight.
      db
        .prepare(
          "UPDATE bw_transactions SET status = 'captured', stripe_id = ? WHERE sale_id = ? AND shop_id = ? AND status = 'pending' AND type != 'refund'",
        )
        .bind(piId, saleId, sale.shop_id),
      db
        .prepare(
          "UPDATE bw_commission_ledger SET status = 'transferred' WHERE sale_id = ? AND shop_id = ? AND status = 'pending' AND commission_amount_pence >= 0",
        )
        .bind(saleId, sale.shop_id),
      ...completion.slice(1),
    ]);
    if ((results[1]?.meta?.changes ?? 0) !== 1) {
      // Cannot happen while the guard and the flip share one condition.
      reportError("webhook.booking_sale_flip", new Error("The guarded booking flip changed no row"), {
        saleId,
        bookingId: sale.booking_id,
      });
    }
    details.booking_completed = true;
    return { flipped: true, voided: false };
  } catch (err) {
    const now = await db
      .prepare("SELECT status FROM sales WHERE id = ? AND shop_id = ? LIMIT 1")
      .bind(saleId, sale.shop_id)
      .first<{ status: string }>();
    if (now?.status !== "pending") return { flipped: false, voided: false };
    if (await bookingCompletable(db, sale.shop_id, sale.booking_id, requireCapturedDeposit)) throw err;
    const voided = await voidSale(db, sale.shop_id, saleId, "Paid too late for its booking");
    if (!voided.claimed || voided.before !== "pending") return { flipped: false, voided: false };
    details.booking_completed = false;
    return { flipped: false, voided: true };
  }
}

/**
 * Refund a payment that landed on a voided till sale. Void means the sale
 * never happened (a void is refused once the money moved), so the payment is
 * owed back in full. Same shape as refundOwedDeposit: the debt is recorded
 * first, as a pending refund tx with no Stripe id, together with the PI that
 * paid (so charge.refunded can find the sale); then the refund is sent and
 * its id stamped. Every step is safe to repeat, and a charge Stripe says is
 * already refunded counts as done.
 *
 * Both the record and the lookup require the sale to be voided: a completed
 * sale's pending refund tx with no Stripe id is a till refund in flight, and
 * is never touched here.
 */
async function refundOwedSale(
  secret: string,
  db: Env["DB"],
  saleId: string,
  piId: string,
  details: Record<string, unknown>,
): Promise<void> {
  await db.batch([
    db
      .prepare(
        `INSERT INTO bw_transactions (id, booking_id, sale_id, shop_id, type, amount_pence, status, stripe_id)
         SELECT ?, NULL, s.id, s.shop_id, 'refund', t.amount_pence, 'pending', NULL
           FROM sales s
           JOIN bw_transactions t ON t.sale_id = s.id AND t.type = 'sale'
          WHERE s.id = ? AND s.status = 'voided' AND s.tender_type = 'stripe' AND t.amount_pence > 0
            AND (s.stripe_payment_intent_id IS NULL OR s.stripe_payment_intent_id = ?)
            AND NOT EXISTS (SELECT 1 FROM bw_transactions r WHERE r.sale_id = s.id AND r.type = 'refund')
          LIMIT 1`,
      )
      .bind(crypto.randomUUID(), saleId, piId),
    db
      .prepare(
        "UPDATE sales SET stripe_payment_intent_id = ? WHERE id = ? AND status = 'voided' AND stripe_payment_intent_id IS NULL",
      )
      .bind(piId, saleId),
  ]);
  const owed = await db
    .prepare(
      `SELECT r.id, r.shop_id, r.amount_pence FROM bw_transactions r
         JOIN sales s ON s.id = r.sale_id AND s.status = 'voided'
        WHERE r.sale_id = ? AND r.type = 'refund' AND r.stripe_id IS NULL AND r.status = 'pending'
        LIMIT 1`,
    )
    .bind(saleId)
    .first<{ id: string; shop_id: string; amount_pence: number }>();
  if (!owed) return;
  details.sale_refund_owed = true;
  let refundId: string | null = null;
  try {
    const refund = await createRefund({
      secret,
      paymentIntentId: piId,
      amountPence: Number(owed.amount_pence),
      metadata: { shopId: owed.shop_id, saleId, type: "void_refund" },
      idempotencyKey: `void-refund:${saleId}`,
    });
    refundId = refund.id;
  } catch (err) {
    if (!isStripeErrorCode(err, "charge_already_refunded")) throw err;
  }
  if (refundId) {
    await db
      .prepare("UPDATE bw_transactions SET stripe_id = ? WHERE id = ? AND stripe_id IS NULL")
      .bind(refundId, owed.id)
      .run();
  }
  details.sale_refunded = true;
}

async function setSaleStatus(db: Env["DB"], saleId: string, status: string) {
  await db
    .prepare("UPDATE sales SET status = ? WHERE id = ?")
    .bind(status, saleId)
    .run();
  await db
    .prepare("UPDATE bw_commission_ledger SET status = ? WHERE sale_id = ?")
    .bind(status, saleId)
    .run();
}

/**
 * Move a booking's booking-only commission rows to `to`. With `from` (a
 * booking payment settling), only rows in that status move. Either way a row
 * that also names a sale is left alone: it belongs to that sale (take payment
 * on a booking, or the old appointment checkout), whose own settlement moves
 * it by sale id (settleSale), and whose status, refunds and commission a
 * deposit event never changes. A cash booking sale's row stays owed even
 * when the booking's deposit lands after it.
 */
async function setLedgerStatus(
  db: Env["DB"],
  bookingId: string,
  from: string | null,
  to: string,
) {
  if (from) {
    await db
      .prepare(
        "UPDATE bw_commission_ledger SET status = ? WHERE booking_id = ? AND status = ? AND sale_id IS NULL",
      )
      .bind(to, bookingId, from)
      .run();
  } else {
    await db
      .prepare(
        "UPDATE bw_commission_ledger SET status = ? WHERE booking_id = ? AND sale_id IS NULL",
      )
      .bind(to, bookingId)
      .run();
  }
}

r.post("/stripe", async (c) => {
  const secret = c.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    reportError(
      "webhook.stripe",
      new Error("STRIPE_WEBHOOK_SECRET not configured"),
      {},
    );
    return c.json({ success: false, error: "Webhook not configured" }, 500);
  }

  const payload = await c.req.text();
  const valid = await verifyStripeSignature(
    payload,
    c.req.header("Stripe-Signature"),
    secret,
  );
  if (!valid) {
    return c.json({ success: false, error: "Invalid signature" }, 400);
  }

  let event: StripeEvent;
  try {
    event = JSON.parse(payload) as StripeEvent;
  } catch {
    return c.json({ success: false, error: "Invalid payload" }, 400);
  }
  if (!event?.id || !event?.type || !event?.data?.object) {
    return c.json({ success: false, error: "Malformed event" }, 400);
  }

  // The audit entry is the verified event: one started/outcome pair, written
  // after signature and payload checks and BEFORE the dedupe insert, so a
  // refused (503) event is not deduped and Stripe's retry processes normally.
  const audit = {
    shopId: null as string | null,
    entityType: null as string | null,
    entityId: null as string | null,
    changes: null as Record<string, [unknown, unknown]> | null,
    // `resolved` turns true where a case resolved a stored row it acted on;
    // an unhandled type, or an event whose tx or row is unknown, stays false.
    // (Not `handled`: the API worker's webhook uses that key for "event type
    // handled", a different fact.)
    details: { resolved: false } as Record<string, unknown>,
  };
  const baseDetails = { event_id: stripeToken(event.id), event_type: stripeToken(event.type) };

  const processEvent = async (): Promise<Response> => {
    // Dedup: Stripe retries deliveries; only the first sees changes === 1.
    const dedup = await c.env.DB.prepare(
      "INSERT OR IGNORE INTO processed_stripe_events (id, type) VALUES (?, ?)",
    )
      .bind(event.id, event.type)
      .run();
    if ((dedup.meta?.changes ?? 0) === 0) {
      audit.details = { duplicate: true };
      return c.json({ received: true, duplicate: true });
    }

    const db = c.env.DB;
    const obj = event.data.object;

    try {
      switch (event.type) {
        case "account.updated": {
          const accountId = String(obj.id ?? "");
          const onboarded =
            Boolean(obj.charges_enabled) && Boolean(obj.details_submitted)
              ? 1
              : 0;
          if (accountId) {
            // The `before` is read in the SAME batch as the write (Ruling P13):
            // the GET connect/status sync races this flip.
            const [beforeRows] = await db.batch([
              db
                .prepare(
                  "SELECT id, stripe_connect_onboarded FROM shops WHERE stripe_connect_account_id = ? LIMIT 1",
                )
                .bind(accountId),
              db
                .prepare(
                  "UPDATE shops SET stripe_connect_onboarded = ? WHERE stripe_connect_account_id = ?",
                )
                .bind(onboarded, accountId),
            ]);
            const shop = (
              beforeRows?.results as
                | Array<{ id: string; stripe_connect_onboarded: number | null }>
                | undefined
            )?.[0];
            if (shop) {
              audit.shopId = shop.id;
              audit.entityType = "shop";
              audit.entityId = shop.id;
              audit.details.resolved = true;
              const before = Number(shop.stripe_connect_onboarded ?? 0);
              if (before !== onboarded) {
                audit.changes = {
                  stripe_connect_onboarded: [before, onboarded],
                };
              }
            }
          }
          break;
        }

        case "payment_intent.succeeded": {
          const piId = String(obj.id ?? "");
          if (!piId) break;
          const metadata = (obj.metadata ?? {}) as Record<string, unknown>;
          const marked = await markTransactionsByStripeId(db, piId, "captured");
          // Sales spine (WS-3): a counter sale's Checkout Session recorded the
          // session id, not the PI id, so the tx lookup misses — the saleId in
          // the PI metadata is the canonical reference either way.
          const saleId =
            marked.saleId ??
            (typeof metadata.saleId === "string"
              ? String(metadata.saleId)
              : null);
          if (saleId) {
            // Entity and shop come from the sale row, never from metadata.
            // Read before settling, so a failed entry still names its sale.
            const saleShop = await shopOfSale(db, saleId);
            if (saleShop) {
              audit.shopId = saleShop;
              audit.entityType = "sale";
              audit.entityId = saleId;
              audit.details.resolved = true;
            }
            // A till QR sale paying a booking's balance is decided against
            // its booking (settleBookingSale). Only `type: "sale"`: the old
            // appointment checkout's balance sale also carries a booking,
            // which it completed when it was rung.
            const bookingSale =
              metadata.type === "sale" ? await pendingBookingSale(db, saleId) : null;
            const settled = bookingSale
              ? await settleBookingSale(db, saleId, piId, bookingSale, audit.details)
              : { ...(await settleSale(db, saleId, piId)), voided: false };
            if (saleShop) {
              if (settled.flipped) {
                audit.changes = { status: ["pending", "completed"] };
              } else if (settled.voided) {
                audit.changes = { status: ["pending", "voided"] };
              }
            }
            // Not settled by this delivery: either already completed (a
            // redelivery), voided before the customer paid, or voided just
            // now because its booking closed first. Only the voided cases
            // are owed back; refundOwedSale checks which. It runs after the
            // attribution above, so a failed refund's entry still names its
            // sale.
            if (!settled.flipped) {
              await refundOwedSale(c.env.STRIPE_SECRET_KEY, db, saleId, piId, audit.details);
            }
            // The booking completed with this payment: its review request
            // follows the same rule as "Mark as completed".
            if (settled.flipped && bookingSale) {
              const { shop_id: reviewShopId, booking_id: reviewBookingId } = bookingSale;
              try {
                c.executionCtx.waitUntil(sendReviewRequest(c.env, reviewShopId, reviewBookingId));
              } catch (e) {
                reportError("review_request", e, { shopId: reviewShopId, bookingId: reviewBookingId });
              }
            }
          }
          // The booking-money steps below (deposit, ledger by booking, the
          // old checkout's balance stamp) are not for a till sale: a booking
          // it pays for is settled with the sale above, and left alone when
          // the payment came too late.
          const bookingId =
            metadata.type === "sale"
              ? null
              : marked.bookingId ??
                (typeof metadata.bookingId === "string"
                  ? String(metadata.bookingId)
                  : null);
          if (bookingId && audit.entityType === null) {
            const bookingShop = await shopOfBooking(db, bookingId);
            if (bookingShop) {
              audit.shopId = bookingShop;
              audit.entityType = "booking";
              audit.entityId = bookingId;
              audit.details.resolved = true;
            }
          }

          // Customer deposit (migration 041): the charge settled, so the
          // booking becomes real — flip pending → confirmed, point the deposit
          // tx at the PI (refunds/disputes resolve by stripe_id), stamp
          // deposit_paid_at (the appointment checkout treats the deposit as a
          // paid credit, never a capturable hold), and only now send the
          // confirmation email + enqueue the reminder.
          if (bookingId && metadata.type === "booking_deposit") {
            // One batch (one D1 transaction), so every statement sees the same
            // booking status. A Checkout Session stays payable for 31 minutes,
            // so the deposit can land on a booking that was cancelled meanwhile
            // (abandon, staff cancel, expiry). That money is owed back: the
            // first statement records the debt as a pending refund tx with no
            // Stripe id yet. It runs BEFORE the capture so it reads the deposit
            // tx as it stood: a 'captured' tx means this PI already settled
            // the booking (confirmed, or later cancelled with the deposit
            // kept), and that is never refunded here.
            const [, , , , flip] = await db.batch([
              db
                .prepare(
                  `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
                   SELECT ?, b.id, b.shop_id, 'refund', t.amount_pence, 'pending', NULL
                     FROM bookings b
                     JOIN bw_transactions t ON t.booking_id = b.id AND t.type = 'deposit'
                    WHERE b.id = ? AND b.status = 'cancelled' AND t.status IN ('pending', 'cancelled')
                      AND t.amount_pence > 0
                      AND NOT EXISTS (SELECT 1 FROM bw_transactions r WHERE r.booking_id = b.id AND r.type = 'refund')
                    LIMIT 1`,
                )
                .bind(crypto.randomUUID(), bookingId),
              // While a refund is owed, kill the checkout deposit credit, as
              // the staff cancel refund does, so a reinstated booking can never
              // be credited money that went back. The refund amount comes from
              // the record above, not from these columns.
              db
                .prepare(
                  `UPDATE bw_booking_state SET deposit_amount_pence = 0, deposit_application_fee_pence = 0,
                     updated_at = datetime('now')
                   WHERE booking_id = ? AND EXISTS (
                     SELECT 1 FROM bw_transactions r
                      WHERE r.booking_id = ? AND r.type = 'refund' AND r.sale_id IS NULL
                        AND r.stripe_id IS NULL AND r.status = 'pending')`,
                )
                .bind(bookingId, bookingId),
              // 'cancelled' too: the refund paths look the deposit up by the PI id.
              db
                .prepare(
                  "UPDATE bw_transactions SET status = 'captured', stripe_id = ? WHERE booking_id = ? AND type = 'deposit' AND status IN ('pending', 'cancelled')",
                )
                .bind(piId, bookingId),
              db
                .prepare(
                  `UPDATE bw_booking_state SET deposit_paid_at = datetime('now'), stripe_payment_intent_id = ?,
                     updated_at = datetime('now')
                   WHERE booking_id = ? AND deposit_paid_at IS NULL`,
                )
                .bind(piId, bookingId),
              db
                .prepare(
                  "UPDATE bookings SET status = 'confirmed' WHERE id = ? AND status = 'pending'",
                )
                .bind(bookingId),
            ]);
            const flipped = (flip?.meta?.changes ?? 0) === 1;
            await refundOwedDeposit(c.env.STRIPE_SECRET_KEY, db, bookingId, piId, audit.details);
            if (audit.entityType === "booking") {
              // A late payment on a booking that is no longer pending still
              // stamps deposit_paid_at above, but the flip changes no row.
              audit.details.booking_flipped = flipped;
              if (flipped) {
                audit.changes = { status: ["pending", "confirmed"] };
              }
            }
            if (flipped) {
              const details = await db
                .prepare(
                  `SELECT b.shop_id, b.customer_name, b.customer_email, b.booking_date, b.start_time, b.amount_pence,
                          s.name AS shop_name, s.slug AS shop_slug, s.timezone AS shop_timezone,
                          sv.name AS service_name, sv.duration_min,
                          stf.display_name AS staff_name
                   FROM bookings b
                   JOIN shops s ON s.id = b.shop_id
                   JOIN services sv ON sv.id = b.service_id
                   LEFT JOIN staff stf ON stf.id = b.staff_id
                   WHERE b.id = ? LIMIT 1`,
                )
                .bind(bookingId)
                .first<{
                  shop_id: string;
                  customer_name: string;
                  customer_email: string;
                  booking_date: string;
                  start_time: string;
                  amount_pence: number;
                  shop_name: string;
                  shop_slug: string;
                  shop_timezone: string | null;
                  service_name: string;
                  duration_min: number;
                  staff_name: string | null;
                }>();
              if (details) {
                await runBookingSideEffects(c.env, {
                  bookingId,
                  shopId: details.shop_id,
                  shopName: details.shop_name,
                  shopSlug: details.shop_slug,
                  customerName: details.customer_name,
                  customerEmail: details.customer_email,
                  serviceName: details.service_name,
                  staffName: details.staff_name ?? "your specialist",
                  bookingDate: details.booking_date,
                  startISO: details.start_time,
                  timezone: details.shop_timezone ?? "Europe/London",
                  durationMin: details.duration_min,
                  amountPence: details.amount_pence,
                });
              }
            }
          }
          if (bookingId) {
            // Money has actually settled: the commission is now real.
            await setLedgerStatus(db, bookingId, "pending", "transferred");
            // The balance PI settling marks the checkout fully paid.
            await db
              .prepare(
                `UPDATE bw_booking_state SET completed_at = datetime('now'), updated_at = datetime('now')
                 WHERE booking_id = ? AND stripe_balance_pi = ? AND completed_at IS NULL`,
              )
              .bind(bookingId, piId)
              .run();
          }
          break;
        }

        case "charge.refunded": {
          const piId = String(obj.payment_intent ?? "");
          if (!piId) break;

          // Which sale/booking does this charge belong to? The ORIGINAL money tx
          // carries the PI id (settleSale) — refund txs are excluded so a partial
          // refund doesn't resolve to itself.
          const origin = await db
            .prepare(
              "SELECT booking_id, sale_id FROM bw_transactions WHERE stripe_id = ? AND type != 'refund' LIMIT 1",
            )
            .bind(piId)
            .first<{ booking_id: string | null; sale_id: string | null }>();

          // A voided sale is out of the books. The refund of a payment that
          // landed on it (refundOwedSale) books nothing: no return, no
          // refunded_pence, no status change; it only completes that refund's
          // record. The sale is found by its tx, or, when no money tx carries
          // this PI (a voided sale's tx keeps its session id), by the PI that
          // paid it. A booking's money tx skips the lookup.
          const voidedSale = origin?.sale_id
            ? await db
                .prepare("SELECT id, shop_id FROM sales WHERE id = ? AND status = 'voided' LIMIT 1")
                .bind(origin.sale_id)
                .first<{ id: string; shop_id: string }>()
            : !origin
              ? await db
                  .prepare(
                    "SELECT id, shop_id FROM sales WHERE stripe_payment_intent_id = ? AND status = 'voided' LIMIT 1",
                  )
                  .bind(piId)
                  .first<{ id: string; shop_id: string }>()
              : null;
          if (voidedSale) {
            audit.shopId = voidedSale.shop_id;
            audit.entityType = "sale";
            audit.entityId = voidedSale.id;
            audit.details.resolved = true;
            await db
              .prepare(
                "UPDATE bw_transactions SET status = 'completed' WHERE sale_id = ? AND type = 'refund' AND status = 'pending'",
              )
              .bind(voidedSale.id)
              .run();
            break;
          }

          if (origin?.sale_id) {
            const saleId = origin.sale_id;
            const refundedSaleShop = await shopOfSale(db, saleId);
            if (refundedSaleShop) {
              audit.shopId = refundedSaleShop;
              audit.entityType = "sale";
              audit.entityId = saleId;
              audit.details.resolved = true;
            }
            const pending = await db
              .prepare(
                "SELECT COUNT(*) AS n FROM sale_returns WHERE sale_id = ? AND status = 'pending'",
              )
              .bind(saleId)
              .first<{ n: number }>();

            if ((pending?.n ?? 0) > 0) {
              // API-initiated return(s) (WS-3 Phase 2): the refund is confirmed —
              // settle the return, its refund tx, and the negative ledger
              // reversal rows. refunded_pence was recorded at initiation; the
              // sale flips to 'refunded' only once fully refunded.
              await db.batch([
                db
                  .prepare(
                    "UPDATE sale_returns SET status = 'completed', completed_at = datetime('now') WHERE sale_id = ? AND status = 'pending'",
                  )
                  .bind(saleId),
                db
                  .prepare(
                    "UPDATE bw_transactions SET status = 'completed' WHERE sale_id = ? AND type = 'refund' AND status = 'pending'",
                  )
                  .bind(saleId),
                db
                  .prepare(
                    "UPDATE bw_commission_ledger SET status = 'transferred' WHERE sale_id = ? AND status = 'pending' AND commission_amount_pence < 0",
                  )
                  .bind(saleId),
                db
                  .prepare(
                    "UPDATE sales SET status = 'refunded' WHERE id = ? AND status = 'completed' AND refunded_pence >= subtotal_pence - discount_pence",
                  )
                  .bind(saleId),
              ]);
            } else {
              // Dashboard-initiated refund (no return row of ours). It cannot be
              // attributed to lines (no sale_return_items, no restock), but the
              // MONEY is booked so revenue and owed commission stay honest:
              // the newly refunded delta = the charge's cumulative
              // amount_refunded minus every refund tx already booked for this
              // sale. Replays and API-return echoes therefore net to zero.
              const amount = Number(obj.amount ?? 0);
              const amountRefunded = Number(obj.amount_refunded ?? 0);

              const sale = await db
                .prepare(
                  "SELECT subtotal_pence, discount_pence, deposit_credit_pence, refunded_pence, business_day_id FROM sales WHERE id = ? LIMIT 1",
                )
                .bind(saleId)
                .first<{
                  subtotal_pence: number;
                  discount_pence: number;
                  deposit_credit_pence: number;
                  refunded_pence: number;
                  business_day_id: string | null;
                }>();
              const booked = await db
                .prepare(
                  "SELECT COALESCE(SUM(amount_pence), 0) AS total FROM bw_transactions WHERE sale_id = ? AND type = 'refund'",
                )
                .bind(saleId)
                .first<{ total: number }>();
              const customerDelta = amountRefunded - Number(booked?.total ?? 0);

              if (sale && customerDelta > 0) {
                // Sale-value portion caps at what is still un-refunded; any
                // excess was tip/commission coming back and lives only in the
                // tx row (refunded_pence tracks sale value, matching returns).
                // A booking sale's deposit was paid online, not by this
                // charge: only the till's part is refundable here, as at the
                // till.
                const outstanding = Math.max(
                  0,
                  sale.subtotal_pence -
                    sale.discount_pence -
                    Number(sale.deposit_credit_pence ?? 0) -
                    sale.refunded_pence,
                );
                const saleDelta = Math.min(customerDelta, outstanding);

                // Pro-rata split + reversal at the sale's snapshot rates, same
                // shape as an API-initiated return's compensating ledger row.
                const ledgerRow = await db
                  .prepare(
                    `SELECT services_amount_pence, retail_amount_pence, commission_rate,
                            retail_commission_rate, commission_bearer
                     FROM bw_commission_ledger
                     WHERE sale_id = ? AND commission_amount_pence >= 0 LIMIT 1`,
                  )
                  .bind(saleId)
                  .first<{
                    services_amount_pence: number;
                    retail_amount_pence: number;
                    commission_rate: number;
                    retail_commission_rate: number;
                    commission_bearer: string;
                  }>();

                const refundsList =
                  (obj.refunds as { data?: Array<{ id?: string }> } | undefined)
                    ?.data ?? [];
                const lastRefundId =
                  refundsList.length > 0
                    ? String(refundsList[refundsList.length - 1]?.id ?? "")
                    : "";
                const txStripeId =
                  lastRefundId || `dashboard-refund:${piId}:${amountRefunded}`;

                const stmts = [
                  db
                    .prepare(
                      `INSERT INTO bw_transactions (id, booking_id, sale_id, shop_id, type, amount_pence, status, stripe_id)
                       SELECT ?, NULL, id, shop_id, 'refund', ?, 'completed', ? FROM sales WHERE id = ?`,
                    )
                    .bind(crypto.randomUUID(), customerDelta, txStripeId, saleId),
                  db
                    .prepare(
                      "UPDATE sales SET refunded_pence = refunded_pence + ? WHERE id = ?",
                    )
                    .bind(saleDelta, saleId),
                  db
                    .prepare(
                      "UPDATE sales SET status = 'refunded' WHERE id = ? AND status = 'completed' AND refunded_pence >= subtotal_pence - discount_pence",
                    )
                    .bind(saleId),
                ];

                if (saleDelta > 0 && ledgerRow) {
                  const svc = Number(ledgerRow.services_amount_pence);
                  const ret = Number(ledgerRow.retail_amount_pence);
                  const base = svc + ret;
                  const refundServices =
                    base > 0 ? Math.round((saleDelta * svc) / base) : 0;
                  const refundRetail = saleDelta - refundServices;
                  const commissionReversal =
                    calculateCommissionPence(
                      refundServices,
                      Number(ledgerRow.commission_rate),
                    ).commission_pence +
                    calculateCommissionPence(
                      refundRetail,
                      Number(ledgerRow.retail_commission_rate),
                    ).commission_pence;
                  // 'pending' — an owed adjustment netted off the shop's owed
                  // commission. Unlike an API return, nothing later confirms the
                  // application fee actually came back (the dashboard checkbox
                  // is not visible from charge.refunded), so it is never
                  // asserted 'transferred' here.
                  stmts.push(
                    db
                      .prepare(
                        `INSERT INTO bw_commission_ledger (id, shop_id, business_day_id, booking_id, sale_id,
                           services_amount_pence, retail_amount_pence, commission_rate, retail_commission_rate,
                           commission_amount_pence, commission_bearer, status)
                         SELECT ?, shop_id, ?, NULL, id, ?, ?, ?, ?, ?, ?, 'pending' FROM sales WHERE id = ?`,
                      )
                      .bind(
                        crypto.randomUUID(),
                        sale.business_day_id,
                        -refundServices,
                        -refundRetail,
                        Number(ledgerRow.commission_rate),
                        Number(ledgerRow.retail_commission_rate),
                        -commissionReversal,
                        ledgerRow.commission_bearer,
                        saleId,
                      ),
                  );
                }
                await db.batch(stmts);
              }

              // A cumulative FULL refund also flips the original money txs and
              // the sale, exactly as before.
              if (amount > 0 && amountRefunded >= amount) {
                await markTransactionsByStripeId(db, piId, "refunded");
                await setSaleStatus(db, saleId, "refunded");
              }
            }
            break;
          }

          // Booking-only money (deposits/balances without a sale): legacy path.
          const marked = await markTransactionsByStripeId(db, piId, "refunded");
          if (marked.bookingId) {
            const refundedBookingShop = await shopOfBooking(db, marked.bookingId);
            if (refundedBookingShop) {
              audit.shopId = refundedBookingShop;
              audit.entityType = "booking";
              audit.entityId = marked.bookingId;
              audit.details.resolved = true;
            }
            // Only the booking-only commission rows: a row that also names a
            // sale (a booking that was later paid at the till, or checked out)
            // is that sale's, and a deposit refund never changes it. The same
            // rule as a deposit dispute.
            await setLedgerStatus(db, marked.bookingId, null, "refunded");
            // Kill the checkout deposit-credit even when the refund happened
            // out-of-band (Stripe dashboard) or the cancel endpoint crashed
            // before recording — the webhook is the durable reconciler.
            await db
              .prepare(
                `UPDATE bw_booking_state SET deposit_amount_pence = 0, deposit_application_fee_pence = 0,
                   updated_at = ? WHERE booking_id = ?`
              )
              .bind(new Date().toISOString(), marked.bookingId)
              .run();
            // Complete the refund tx the deposit-cancel endpoint inserted (it
            // carries the refund id, not the PI id, so the mark above cannot
            // touch it) — mirrors the sale-refund completion above.
            await db
              .prepare(
                "UPDATE bw_transactions SET status = 'completed' WHERE booking_id = ? AND type = 'refund' AND status = 'pending'"
              )
              .bind(marked.bookingId)
              .run();
          }
          break;
        }

        case "checkout.session.expired": {
          // Customer deposit abandoned: the session lapsed unpaid, so the
          // pending booking releases its slot (idx_bookings_active_slot ignores
          // cancelled rows). Guarded on deposit_paid_at so a stale/duplicate
          // event can never cancel a booking whose money actually arrived.
          const sessionId = String(obj.id ?? "");
          const metadata = (obj.metadata ?? {}) as Record<string, unknown>;

          // A till sale's QR page lapsed unpaid: it can never be paid now, so
          // its pending sale is voided and the claimed stock goes back. The
          // sale must still be pending on THIS session; voidSale's guarded
          // batch makes a sale paid or voided meanwhile a no-op.
          if (sessionId && metadata.type === "sale" && typeof metadata.saleId === "string") {
            const sale = await db
              .prepare(
                "SELECT id, shop_id FROM sales WHERE id = ? AND stripe_checkout_session_id = ? AND status = 'pending' LIMIT 1",
              )
              .bind(metadata.saleId, sessionId)
              .first<{ id: string; shop_id: string }>();
            if (sale) {
              audit.shopId = sale.shop_id;
              audit.entityType = "sale";
              audit.entityId = sale.id;
              audit.details.resolved = true;
              const voided = await voidSale(db, sale.shop_id, sale.id, "Checkout expired unpaid");
              if (voided.claimed) {
                audit.changes = { status: [voided.before, "voided"] };
              }
            }
            break;
          }

          const bookingId =
            typeof metadata.bookingId === "string" ? metadata.bookingId : null;
          if (!sessionId || !bookingId || metadata.type !== "booking_deposit")
            break;
          const st = await db
            .prepare(
              `SELECT booking_id FROM bw_booking_state
               WHERE booking_id = ? AND stripe_checkout_session_id = ? AND deposit_paid_at IS NULL LIMIT 1`,
            )
            .bind(bookingId, sessionId)
            .first<{ booking_id: string }>();
          if (st) {
            // The state row matched, so the booking id is a stored one.
            const expiredShop = await shopOfBooking(db, bookingId);
            if (expiredShop) {
              audit.shopId = expiredShop;
              audit.entityType = "booking";
              audit.entityId = bookingId;
              audit.details.resolved = true;
            }
            const results = await db.batch([
              db
                .prepare(
                  "UPDATE bookings SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
                )
                .bind(bookingId),
              db
                .prepare(
                  "UPDATE bw_transactions SET status = 'cancelled' WHERE booking_id = ? AND type = 'deposit' AND status = 'pending'",
                )
                .bind(bookingId),
            ]);
            // The webhook's entry is not in this batch, so the change is read
            // off the guarded write itself (Ruling P13).
            if (results[0]?.meta?.changes === 1) {
              audit.changes = { status: ["pending", "cancelled"] };
            }
          }
          break;
        }

        case "charge.dispute.created": {
          const piId = String(obj.payment_intent ?? "");
          if (!piId) break;
          let marked = await markTransactionsByStripeId(db, piId, "disputed");
          if (!marked.saleId && !marked.bookingId) {
            marked = await placeEarlyDispute(c.env.STRIPE_SECRET_KEY, db, piId, event.id);
          }
          if (marked.saleId) await setSaleStatus(db, marked.saleId, "disputed");
          if (marked.bookingId)
            await setLedgerStatus(db, marked.bookingId, null, "disputed");
          // Ruling P14: a dispute changes stored rows, so it is resolved like
          // charge.refunded. Resolve the sale first, then the booking, from
          // the tx's stored ids; details only (no changes).
          const disputedSaleShop = marked.saleId
            ? await shopOfSale(db, marked.saleId)
            : null;
          if (marked.saleId && disputedSaleShop) {
            audit.shopId = disputedSaleShop;
            audit.entityType = "sale";
            audit.entityId = marked.saleId;
            audit.details.resolved = true;
          } else if (marked.bookingId) {
            const disputedBookingShop = await shopOfBooking(db, marked.bookingId);
            if (disputedBookingShop) {
              audit.shopId = disputedBookingShop;
              audit.entityType = "booking";
              audit.entityId = marked.bookingId;
              audit.details.resolved = true;
            }
          }
          break;
        }

        default:
          // Recorded in processed_stripe_events; nothing to reconcile.
          break;
      }
    } catch (err) {
      // Release the dedup row before returning 500 — otherwise Stripe's retry
      // of this event would be treated as a duplicate and the side effects lost.
      reportError("webhook.stripe_handler", err, {
        eventId: event.id,
        eventType: event.type,
      });
      await db
        .prepare("DELETE FROM processed_stripe_events WHERE id = ?")
        .bind(event.id)
        .run();
      return c.json({ success: false, error: "Handler failed" }, 500);
    }

    return c.json({ received: true });
  };

  try {
    return await auditFor(c, "webhook", SYSTEM_ACTOR).run(
      { action: "payment.stripe.webhook", details: baseDetails },
      processEvent,
      statusOutcome((res) => ({
        shopId: audit.shopId,
        entityType: audit.entityType,
        entityId: audit.entityId,
        details: { ...baseDetails, ...audit.details },
        // Ruling P15: a 4xx/5xx outcome carries no changes. If a guarded flip
        // committed and a LATER write in the same handler failed, the outcome
        // is failed with changes dropped; details keep booking_flipped and
        // resolved. Stripe's retry then records no change, because the flip is
        // already done.
        changes: res.status < 400 ? audit.changes : null,
      }))
    );
  } catch (e) {
    if (e instanceof AuditWriteError) return auditRefused(c);
    throw e;
  }
});

export default r;
