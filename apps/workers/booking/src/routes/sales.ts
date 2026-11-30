/**
 * WS-3 Phase 1: counter POS on the unified sales spine.
 *
 * Mounted under /booking/shops (auth + requireShopAccess: developer, or the
 * shop's own admin/staff). Ringing a sale is allowed for staff (user decision
 * P5); voiding is admin/developer only, except that staff may cancel an
 * unpaid QR payment for a booking (staffMayVoid).
 *
 * Tenders:
 *   cash / card_external — record-only: the shop takes the money itself; the
 *     sale completes immediately and the platform commission is ledgered as
 *     owed ('pending' — WS-2 honesty: never 'transferred' without settlement).
 *   stripe — a hosted Checkout Session on the shop's Connect account
 *     (destination charge, application fee = commission). The counter shows
 *     the session URL as a QR; payment_intent.succeeded settles the sale.
 *     On a booking it charges the balance (total less the deposit credit),
 *     the fee is the commission the deposit did not already collect, and the
 *     booking stays open until the payment lands.
 */
import { Hono } from "hono";
import type { Env } from "../types.js";
import { getUser } from "../middleware/auth.js";
import { shopExists } from "../middleware/shop-access.js";
import { isCalendarDate, shopDayBounds, shopDaySql, shopToday } from "../lib/time.js";
import { getShopTimeZone } from "../db/queries.js";
import { d1Rows } from "../lib/d1-helpers.js";
import {
  createCheckoutSession,
  createRefund,
  isDefiniteStripeRefusal,
  listRefundsForPaymentIntent,
} from "../lib/stripe.js";
import { expireSessionBestEffort } from "../lib/checkout-expiry.js";
import { staffMayVoid, voidRefusal, voidSale, type VoidableSale } from "../lib/sale-void.js";
import { calculateCommissionPence, readJsonObject } from "@repo/utils";
import {
  SaleInputError,
  resolveSaleLines,
  resolveConsumption,
  sumByType,
  computeCommission,
  buildSaleBatch,
  stockMovementStatements,
  claimSaleStock,
  releaseSaleStock,
  type ResolvedLine,
  type SaleLineInput,
} from "../lib/sales-core.js";
import { reportError } from "../services/report-error.js";
import { sendReviewRequest } from "../services/review-request.js";
import {
  ALREADY_PAID_MESSAGE,
  DISCOUNT_BELOW_DEPOSIT,
  completeBookingStatements,
  hasLiveSale,
  liveSaleGuardStatement,
  lostClaimRefusal,
  commissionTermsFrom,
  quoteBookingSale,
  type BookingQuote,
} from "../lib/booking-sale.js";
import {
  REQUEST_REQUIRED_MESSAGE,
  SELF_APPROVAL_MESSAGE,
  selfApprovalBlocked,
  claimRefundRequest,
  getRefundRequest,
  parseRefundLines,
  settleRefundRequest,
} from "../lib/refund-requests.js";
import { AuditWriteError } from "@repo/audit";
import { auditFor, auditRefused, statusOutcome } from "../audit/context.js";

const r = new Hono<{ Bindings: Env }>();

const isHttps = (u: unknown): u is string =>
  typeof u === "string" && (u.startsWith("https://") || u.startsWith("http://localhost"));

function nonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0;
}

r.post("/:shopId/sales", async (c) => {
  const shopId = c.req.param("shopId");
  const db = c.env.DB;
  if (!(await shopExists(c, shopId))) {
    return c.json({ success: false, error: "Shop not found" }, 404);
  }

  const body = await readJsonObject<{
    items?: SaleLineInput[];
    discount_pence?: number;
    tip_pence?: number;
    tender?: string;
    staff_id?: string | null;
    customer_name?: string | null;
    customer_email?: string | null;
    note?: string | null;
    success_url?: string;
    cancel_url?: string;
    booking_id?: unknown;
  }>(c.req);
  if (!body) {
    return c.json({ success: false, error: "Invalid JSON" }, 400);
  }

  const tender = body.tender;
  if (tender !== "cash" && tender !== "card_external" && tender !== "stripe") {
    return c.json({ success: false, error: "tender must be cash, card_external or stripe" }, 400);
  }
  const discountPence = body.discount_pence ?? 0;
  const tipPence = body.tip_pence ?? 0;
  if (!nonNegInt(discountPence) || !nonNegInt(tipPence)) {
    return c.json({ success: false, error: "discount_pence and tip_pence must be non-negative integers (pence)" }, 400);
  }

  // Take payment on a booking: the booked service, its agreed price and the
  // deposit credit come from the same quote the till shows, never the client.
  let quote: BookingQuote | null = null;
  if (body.booking_id !== undefined && body.booking_id !== null) {
    if (typeof body.booking_id !== "string" || !body.booking_id.trim()) {
      return c.json({ success: false, error: "booking_id must be a non-empty string" }, 400);
    }
    const quoted = await quoteBookingSale(db, shopId, body.booking_id.trim());
    if (!quoted.ok) {
      return c.json({ success: false, error: quoted.error }, quoted.status);
    }
    quote = quoted.quote;
  }

  let lines: ResolvedLine[];
  try {
    const items = body.items ?? [];
    // A booking's cart may hold nothing but the booked service.
    const extras = quote && Array.isArray(items) && items.length === 0 ? [] : await resolveSaleLines(db, shopId, items);
    lines = quote ? [quote.baseLine, ...extras] : extras;
  } catch (e) {
    if (e instanceof SaleInputError) {
      return c.json({ success: false, error: e.message }, 400);
    }
    throw e;
  }

  if (body.staff_id) {
    const staff = await db
      .prepare("SELECT id FROM staff WHERE id = ? AND shop_id = ? LIMIT 1")
      .bind(body.staff_id, shopId)
      .first<{ id: string }>();
    if (!staff) return c.json({ success: false, error: "Staff member not found for this shop" }, 400);
  }
  const saleStaffId = body.staff_id || quote?.staffId || null;

  const { servicesPence, retailPence } = sumByType(lines);
  const subtotalPence = servicesPence + retailPence;
  if (discountPence > subtotalPence) {
    return c.json({ success: false, error: "Discount cannot exceed the subtotal" }, 400);
  }
  // The sale is worth at least the deposit already paid, so the customer
  // never ends up having overpaid.
  const depositCreditPence = quote?.depositCreditPence ?? 0;
  if (subtotalPence - discountPence < depositCreditPence) {
    return c.json({ success: false, error: DISCOUNT_BELOW_DEPOSIT }, 400);
  }

  const shopRow = await db
    .prepare("SELECT stripe_connect_account_id, commission_rate, retail_commission_rate, name FROM shops WHERE id = ?")
    .bind(shopId)
    .first<{
      stripe_connect_account_id: string | null;
      commission_rate: number;
      retail_commission_rate: number;
      name: string;
    }>();
  const settings = await db
    .prepare("SELECT commission_bearer FROM shop_settings WHERE shop_id = ? LIMIT 1")
    .bind(shopId)
    .first<{ commission_bearer: string }>();
  const { commissionBearer, commissionRate, retailCommissionRate } = commissionTermsFrom(shopRow, settings);

  const { discountedServicesPence, discountedRetailPence, commissionPence } = computeCommission({
    servicesPence,
    retailPence,
    discountPence,
    commissionRate,
    retailCommissionRate,
  });
  const baseTotalPence = subtotalPence - discountPence + tipPence;
  const customerTotalPence = commissionBearer === "customer" ? baseTotalPence + commissionPence : baseTotalPence;
  // The money taken now. The check above keeps it from going below zero.
  const dueNowPence = customerTotalPence - depositCreditPence;
  // A booking with nothing left to pay takes no money, so it is recorded as
  // cash whichever tender was pressed.
  const saleTender = quote && dueNowPence === 0 ? "cash" : tender;
  // A Stripe QR charge is the money taken now. On a booking its application
  // fee is the commission the deposit's payment did not already collect,
  // never more than the charge itself.
  const applicationFeePence = quote
    ? Math.min(Math.max(0, commissionPence - quote.depositFeePaidPence), dueNowPence)
    : commissionPence;

  const connectId = shopRow?.stripe_connect_account_id?.trim();
  if (saleTender === "stripe") {
    if (!connectId) {
      return c.json({ success: false, error: "Stripe Connect not configured" }, 400);
    }
    if (dueNowPence <= 0) {
      return c.json({ success: false, error: "Stripe payment requires a total greater than zero" }, 400);
    }
    if (!isHttps(body.success_url) || !isHttps(body.cancel_url)) {
      return c.json({ success: false, error: "success_url and cancel_url must be https URLs" }, 400);
    }
  }

  const openDay = await db
    .prepare("SELECT id FROM bw_business_days WHERE shop_id = ? AND date = ? AND status = 'open' LIMIT 1")
    .bind(shopId, shopToday(await getShopTimeZone(db, shopId)))
    .first<{ id: string }>();

  const saleId = crypto.randomUUID();
  const isRecordOnly = saleTender !== "stripe";
  // A record-only booking sale completes the booking now. A Stripe QR one
  // leaves it open until the payment lands: the webhook completes it then.
  const completesBooking = quote !== null && isRecordOnly;
  const consumption = await resolveConsumption(db, shopId, lines);
  // Set once the sale batch has completed the booking with it.
  let bookingCompleted = false as boolean;

  // Audit (Plan 3, pattern T): everything from the booking and stock claims to
  // the response runs inside `run`, so a lost claim (409 or 400) records
  // refused and a Stripe failure (502) records failed. The body below is the
  // original, not re-indented. `shopId` is a resolved id: shopExists matched it above.
  let response: Response;
  try {
    response = await auditFor(c).run(
      { action: "pos.sale", shopId, entityType: "sale", entityId: saleId },
      async (): Promise<Response> => {
  // A booking is claimed first, as the old appointment checkout does: the
  // guarded flip to completed, so a double press, or a booking or deposit
  // that changed since the quote, loses here before it touches stock. Any
  // failure after the claim puts the booking back to the status the quote
  // read. The rest of the completion rides in the sale batch. A Stripe QR
  // sale claims nothing: the one-live-sale guard in its batch holds the
  // booking instead.
  const completion = completesBooking && quote
    ? completeBookingStatements(db, {
        shopId,
        bookingId: quote.bookingId,
        totalPence: customerTotalPence,
        commissionPence,
        nowIso: new Date().toISOString(),
        // The credit stands only while the deposit is still captured.
        requireCapturedDeposit: quote.depositCreditPence > 0,
      })
    : [];
  const reopenBooking = async (): Promise<void> => {
    // Only a booking this request claimed: a QR sale's booking was never
    // flipped, and another sale may have completed it meanwhile.
    if (!completesBooking || !quote) return;
    try {
      await db
        .prepare("UPDATE bookings SET status = ? WHERE id = ? AND shop_id = ? AND status = 'completed'")
        .bind(quote.status, quote.bookingId, shopId)
        .run();
    } catch (e) {
      // The booking now reads completed with no sale: someone must reopen it.
      reportError("booking_sale.reopen", e, { shopId, bookingId: quote.bookingId, saleId });
    }
  };
  if (completesBooking && quote) {
    const flip = await completion[0]!.run();
    if ((flip.meta?.changes ?? 0) !== 1) {
      const lost = await lostClaimRefusal(db, shopId, quote.bookingId);
      return c.json({ success: false, error: lost.error }, lost.status);
    }
  }

  // Oversell floor: atomically claim tracked stock before the sale persists.
  // A losing claim names the short products; the cashier fixes the count (or
  // unticks track_stock on the product) and re-rings.
  let stockClaim: Awaited<ReturnType<typeof claimSaleStock>>;
  try {
    stockClaim = await claimSaleStock(db, shopId, lines);
  } catch (e) {
    await reopenBooking();
    throw e;
  }
  if (!stockClaim.ok) {
    await reopenBooking();
    return c.json(
      { success: false, error: `Not enough stock: ${stockClaim.insufficient.join(", ")}` },
      400
    );
  }

  try {
    await db.batch([
      // One live sale per booking, decided in the same transaction as the
      // insert: a sale recorded since this one's quote rolls this one back.
      ...(quote ? [liveSaleGuardStatement(db, shopId, quote.bookingId)] : []),
      ...buildSaleBatch(db, {
        saleId,
        shopId,
        bookingId: quote?.bookingId ?? null,
        businessDayId: openDay?.id ?? null,
        staffId: saleStaffId,
        customerName: body.customer_name?.toString().trim() || quote?.customerName || null,
        customerEmail: body.customer_email?.toString().trim() || quote?.customerEmail || null,
        lines,
        consumption,
        subtotalPence,
        discountPence,
        tipPence,
        totalPence: customerTotalPence,
        depositCreditPence,
        tenderType: saleTender,
        status: isRecordOnly ? "completed" : "pending",
        note: body.note?.toString().trim() || null,
        ledger: {
          servicesAmountPence: discountedServicesPence,
          retailAmountPence: discountedRetailPence,
          commissionRate,
          retailCommissionRate,
          commissionPence,
          commissionBearer,
          // Record-only money never settles through Stripe, so the commission
          // stays 'pending' (owed) — it is collected out-of-band.
          status: "pending",
        },
        // The tender is the money taken now; a booking with nothing left to
        // pay has none.
        transactions:
          quote && dueNowPence === 0
            ? []
            : [
                {
                  type: "sale",
                  amountPence: dueNowPence,
                  status: isRecordOnly ? "captured" : "pending",
                },
              ],
      }),
      ...completion.slice(1),
    ]);
  } catch (e) {
    // The sale never persisted (batch is atomic) — reopen the booking and
    // give the claimed stock back.
    await reopenBooking();
    await releaseSaleStock(db, shopId, stockClaim.claims);
    // The guard lost: another sale holds the booking. Anything else is a
    // real failure.
    if (quote && (await hasLiveSale(db, shopId, quote.bookingId))) {
      return c.json({ success: false, error: ALREADY_PAID_MESSAGE }, 409);
    }
    throw e;
  }
  bookingCompleted = completesBooking;

  let paymentUrl: string | null = null;
  if (saleTender === "stripe") {
    try {
      const session = await createCheckoutSession({
        secret: c.env.STRIPE_SECRET_KEY,
        amountPence: dueNowPence,
        currency: "gbp",
        productName: `Sale at ${shopRow?.name ?? "shop"}`,
        destinationAccount: connectId!,
        applicationFeePence,
        // Still a till sale to the webhook; the booking it pays for is named.
        metadata: quote ? { saleId, shopId, type: "sale", bookingId: quote.bookingId } : { saleId, shopId, type: "sale" },
        successUrl: body.success_url!,
        cancelUrl: body.cancel_url!,
        idempotencyKey: `sale:${saleId}`,
        // The customer pays at the counter, so the QR page need not outlive
        // the visit: Stripe's default is 24 hours. Stripe's minimum is 30
        // minutes from creation; 31 keeps clock skew safe.
        expiresAtEpochS: Math.floor(Date.now() / 1000) + 31 * 60,
      });
      paymentUrl = session.url;
      await db.batch([
        db
          .prepare("UPDATE sales SET stripe_checkout_session_id = ? WHERE id = ?")
          .bind(session.id, saleId),
        db
          .prepare("UPDATE bw_transactions SET stripe_id = ? WHERE sale_id = ?")
          .bind(session.id, saleId),
      ]);
    } catch (e) {
      // Undo the pending sale so stock and the ledger stay truthful; the
      // cashier simply retries once Stripe recovers.
      reportError("sale.checkout_session", e, { shopId, saleId });
      await voidSale(db, shopId, saleId, "Stripe session creation failed");
      return c.json({ success: false, error: e instanceof Error ? e.message : "Stripe error" }, 502);
    }
  }

  return c.json({
    success: true,
    sale: {
      id: saleId,
      status: isRecordOnly ? "completed" : "pending",
      booking_id: quote?.bookingId ?? null,
      subtotal_pence: subtotalPence,
      discount_pence: discountPence,
      tip_pence: tipPence,
      commission_pence: commissionBearer === "customer" ? commissionPence : 0,
      total_pence: customerTotalPence,
      deposit_credit_pence: depositCreditPence,
      due_now_pence: dueNowPence,
      tender_type: saleTender,
      payment_url: paymentUrl,
    },
  });
      },
      statusOutcome((res) =>
        res.status < 400
          ? {
              changes: { status: [null, isRecordOnly ? "completed" : "pending"] as [unknown, unknown] },
              details: {
                tender: saleTender,
                lines: lines.length,
                total_pence: customerTotalPence,
                ...(quote ? { booking_id: quote.bookingId, deposit_credit_pence: depositCreditPence } : {}),
              },
            }
          : {}
      )
    );
  } catch (e) {
    if (e instanceof AuditWriteError) return auditRefused(c);
    throw e;
  }
  // Once the answer is decided: the customer's review request follows the
  // same rule as "Mark as completed" and never holds up the till.
  if (bookingCompleted && quote) {
    const bookingId = quote.bookingId;
    try {
      c.executionCtx.waitUntil(sendReviewRequest(c.env, shopId, bookingId));
    } catch (e) {
      reportError("review_request", e, { shopId, bookingId });
    }
  }
  return response;
});

r.get("/:shopId/sales", async (c) => {
  const shopId = c.req.param("shopId");
  const db = c.env.DB;
  if (!(await shopExists(c, shopId))) {
    return c.json({ success: false, error: "Shop not found" }, 404);
  }
  const timeZone = await getShopTimeZone(db, shopId);
  const date = c.req.query("date") || shopToday(timeZone);
  if (!isCalendarDate(date)) {
    return c.json({ success: false, error: "date must be YYYY-MM-DD" }, 400);
  }
  const { from, to } = shopDayBounds(date, timeZone);
  const rows = await db
    .prepare(
      `SELECT id, booking_id, staff_id, customer_name, subtotal_pence, discount_pence, tip_pence,
              total_pence, deposit_credit_pence, refunded_pence, tender_type, status, created_at, completed_at
       FROM sales
       WHERE shop_id = ? AND ${shopDaySql("created_at")}
       ORDER BY created_at DESC
       LIMIT 100`
    )
    .bind(shopId, from, to)
    .all();
  return c.json({ success: true, data: d1Rows(rows) });
});

r.get("/:shopId/sales/booking-quote/:bookingId", async (c) => {
  const shopId = c.req.param("shopId");
  const bookingId = c.req.param("bookingId");
  const result = await quoteBookingSale(c.env.DB, shopId, bookingId);
  if (!result.ok) {
    return c.json(
      {
        success: false,
        error: result.error,
        ...(result.pendingSaleId ? { pending_sale_id: result.pendingSaleId } : {}),
      },
      result.status
    );
  }
  const q = result.quote;
  return c.json({
    success: true,
    data: {
      booking_id: q.bookingId,
      status: q.status,
      customer_name: q.customerName,
      booking_date: q.bookingDate,
      start_time: q.startTime,
      staff_id: q.staffId,
      service_id: q.baseLine.service_id,
      service_name: q.baseLine.name,
      base_price_pence: q.baseLine.unit_price_pence,
      deposit_credit_pence: q.depositCreditPence,
      deposit_note: q.depositNote,
      commission_bearer: q.commissionBearer,
      // The rates are for the service fee the till adds when the customer
      // bears the commission; a shop that bears it adds none, and staff are
      // not shown its terms.
      ...(q.commissionBearer === "customer"
        ? { commission_rate: q.commissionRate, retail_commission_rate: q.retailCommissionRate }
        : {}),
    },
  });
});

r.get("/:shopId/sales/:saleId", async (c) => {
  const shopId = c.req.param("shopId");
  const saleId = c.req.param("saleId");
  const db = c.env.DB;
  const sale = await db
    .prepare("SELECT * FROM sales WHERE id = ? AND shop_id = ? LIMIT 1")
    .bind(saleId, shopId)
    .first<Record<string, unknown> & TillRoomSale>();
  if (!sale) {
    return c.json({ success: false, error: "Sale not found" }, 404);
  }
  const items = await db
    .prepare(
      `SELECT id, item_type, service_id, product_id, variant_id, name, quantity,
              returned_quantity, unit_price_pence, line_total_pence, staff_id
       FROM sale_items WHERE sale_id = ? ORDER BY created_at`
    )
    .bind(saleId)
    .all<TillRoomItem>();
  const returns = await db
    .prepare(
      `SELECT id, refund_pence, commission_reversal_pence, tender_type, status, reason, created_at, completed_at
       FROM sale_returns WHERE sale_id = ? ORDER BY created_at DESC`
    )
    .bind(saleId)
    .all();
  // What became of the deposit this sale credited, read from the booking's
  // deposit transaction (its sale_id is NULL on purpose).
  let depositNote: "credited" | "refunded" | "disputed" | "none" = "none";
  if (Number(sale.deposit_credit_pence ?? 0) > 0 && sale.booking_id) {
    const tx = await db
      .prepare(
        "SELECT status FROM bw_transactions WHERE booking_id = ? AND shop_id = ? AND type = 'deposit' ORDER BY created_at DESC, rowid DESC LIMIT 1"
      )
      .bind(sale.booking_id, shopId)
      .first<{ status: string }>();
    if (tx?.status === "captured") depositNote = "credited";
    else if (tx?.status === "refunded" || tx?.status === "disputed") depositNote = tx.status;
  }
  // What each part can still refund at the till; null when no deposit was credited.
  let refundLimits: { services_pence: number; retail_pence: number; total_pence: number } | null = null;
  if (Number(sale.deposit_credit_pence ?? 0) > 0) {
    const room = await tillRefundRoom(db, shopId, saleId, sale, items.results ?? []);
    // The parts are sent unbounded: the whole room bounds the SELECTED sum, as
    // priceSaleRefund does, and the panel does the same with total_pence.
    refundLimits = {
      services_pence: room.remaining.servicesPence,
      retail_pence: room.remaining.retailPence,
      total_pence: room.wholeRemainingPence,
    };
  }
  return c.json({
    success: true,
    data: { ...sale, deposit_note: depositNote, refund_limits: refundLimits, items: d1Rows(items), returns: d1Rows(returns) },
  });
});

// ─── POST /:shopId/sales/:saleId/refund — per-line returns (WS-3 Phase 2) ─────
//
// Admin/developer only. Refunds specific quantities of specific lines; the
// refund amount is the discounted line value (sale-level discount allocated
// pro-rata, same split as computeCommission) and tips are never refunded here.
// Product lines restock by default ('return' movements); back-bar consumption
// is NOT restored — those products were used on the client.
//
// Tenders: cash/card_external are record-only (the shop hands money back
// itself; books settle immediately). stripe calls POST /v1/refunds with
// refund_application_fee + reverse_transfer so the platform commission comes
// back proportionally; charge.refunded completes the return (WS-2 honesty:
// nothing is marked settled before Stripe confirms).

type RefundSaleRow = {
  id: string; shop_id: string; subtotal_pence: number; discount_pence: number;
  deposit_credit_pence: number; refunded_pence: number; tender_type: string; status: string;
  stripe_payment_intent_id: string | null; business_day_id: string | null;
};
type RefundSaleItemRow = {
  id: string; item_type: string; product_id: string | null; variant_id: string | null;
  quantity: number; returned_quantity: number; unit_price_pence: number;
  line_total_pence: number; staff_id: string | null;
};
/** What the till took for each part of a booking sale, in sale-value terms:
 *  the most each part can ever refund. */
export interface TillParts {
  servicesPence: number;
  retailPence: number;
}
export type PricedSaleRefund =
  | {
      ok: true;
      sale: RefundSaleRow;
      priced: Array<{ item: RefundSaleItemRow; qty: number; restock: boolean; refundPence: number }>;
      refundPence: number;
      refundServicesPence: number;
      refundRetailPence: number;
      commissionReversalPence: number;
      customerRefundPence: number;
      commissionRate: number;
      retailCommissionRate: number;
      commissionBearer: string;
      /** Set for a sale that credited a deposit; null for any other. */
      tillParts: TillParts | null;
    }
  | { ok: false; error: string; status: 400 | 404 };

/** The refunds recorded so far on one part of sale ?1 in shop ?2: its
 *  `service` lines, or its other (product) lines. Read from the returns' own
 *  line records. Every stored return counts, as in refunded_pence: a Stripe
 *  refund that failed deletes its record. */
function refundedPartSql(part: "services" | "retail"): string {
  return `(SELECT COALESCE(SUM(ri.refund_pence), 0)
             FROM sale_return_items ri
             JOIN sale_returns sr ON sr.id = ri.return_id
             JOIN sale_items si ON si.id = ri.sale_item_id
            WHERE sr.sale_id = ?1 AND sr.shop_id = ?2 AND si.item_type ${part === "services" ? "=" : "!="} 'service')`;
}

async function refundedByPart(db: D1Database, shopId: string, saleId: string): Promise<TillParts> {
  const row = await db
    .prepare(`SELECT ${refundedPartSql("services")} AS services, ${refundedPartSql("retail")} AS retail`)
    .bind(saleId, shopId)
    .first<{ services: number; retail: number }>();
  return { servicesPence: Number(row?.services ?? 0), retailPence: Number(row?.retail ?? 0) };
}

type TillRoomSale = {
  subtotal_pence: number;
  discount_pence: number;
  refunded_pence: number;
  deposit_credit_pence: number;
};
type TillRoomItem = { item_type: string; line_total_pence: number };

/**
 * What each part of a booking sale can still refund at the till, and the most
 * the two together can. The deposit is credited against the services first
 * (its own application fee was taken at the service rate), then the products,
 * in the sale-value terms refunded_pence uses (tip and customer fee excluded).
 * Each part refunds at most what the till took for it less what that part has
 * already refunded, whatever the order of the refunds. The whole till part
 * bounds the sum too: refunded_pence also counts money refunded without lines
 * (a Stripe dashboard refund), and the parts' rounding can sit a penny above
 * it; any excess comes off the services first.
 */
async function tillRefundRoom(
  db: D1Database,
  shopId: string,
  saleId: string,
  sale: TillRoomSale,
  items: TillRoomItem[]
): Promise<{ tillParts: TillParts; remaining: TillParts; wholeRemainingPence: number }> {
  const depositCreditPence = Number(sale.deposit_credit_pence);
  let servicesValue = 0;
  let retailValue = 0;
  for (const item of items) {
    const share =
      sale.subtotal_pence > 0 ? Math.round((sale.discount_pence * item.line_total_pence) / sale.subtotal_pence) : 0;
    const value = item.line_total_pence - share;
    if (item.item_type === "service") servicesValue += value;
    else retailValue += value;
  }
  const serviceCredit = Math.min(depositCreditPence, servicesValue);
  const tillParts: TillParts = {
    servicesPence: Math.max(0, servicesValue - serviceCredit),
    retailPence: Math.max(0, retailValue - (depositCreditPence - serviceCredit)),
  };
  const done = await refundedByPart(db, shopId, saleId);
  return {
    tillParts,
    remaining: {
      servicesPence: Math.max(0, tillParts.servicesPence - done.servicesPence),
      retailPence: Math.max(0, tillParts.retailPence - done.retailPence),
    },
    wholeRemainingPence: Math.max(0, sale.subtotal_pence - sale.discount_pence - depositCreditPence - sale.refunded_pence),
  };
}

/** Bring two part amounts within the whole bound, taking the excess off the services first. */
function boundToWhole(servicesPence: number, retailPence: number, wholePence: number): TillParts {
  const excess = servicesPence + retailPence - wholePence;
  if (excess <= 0) return { servicesPence, retailPence };
  const fromServices = Math.min(excess, servicesPence);
  return { servicesPence: servicesPence - fromServices, retailPence: retailPence - (excess - fromServices) };
}

/** Take one part's priced lines down, first line first, until they sum to
 *  `toPence`, so each line records its share of what actually comes back. No
 *  line goes below 0. */
function trimPart(
  priced: Array<{ item: { item_type: string }; refundPence: number }>,
  services: boolean,
  toPence: number
): void {
  const mine = priced.filter((p) => (p.item.item_type === "service") === services);
  let excess = mine.reduce((sum, p) => sum + p.refundPence, 0) - toPence;
  for (const p of mine) {
    if (excess <= 0) break;
    const cut = Math.min(excess, p.refundPence);
    p.refundPence -= cut;
    excess -= cut;
  }
}

/**
 * Validate and price a refund of `linesIn` on a sale, changing nothing. One
 * formula for both the refund request (what it would return when filed) and
 * the refund itself (what approval returns).
 */
export async function priceSaleRefund(
  db: D1Database,
  shopId: string,
  saleId: string,
  linesIn: Array<{ sale_item_id?: string; quantity?: number; restock?: boolean }>
): Promise<PricedSaleRefund> {
  if (!Array.isArray(linesIn) || linesIn.length === 0) {
    return { ok: false, error: "lines is required", status: 400 };
  }
  const sale = await db
    .prepare(
      `SELECT id, shop_id, subtotal_pence, discount_pence, deposit_credit_pence, refunded_pence, tender_type, status,
              stripe_payment_intent_id, business_day_id
       FROM sales WHERE id = ? AND shop_id = ? LIMIT 1`
    )
    .bind(saleId, shopId)
    .first<RefundSaleRow>();
  if (!sale) return { ok: false, error: "Sale not found", status: 404 };
  if (sale.status !== "completed") {
    return { ok: false, error: "Only completed sales can be refunded (void pending sales instead)", status: 400 };
  }
  if (sale.tender_type === "stripe" && !sale.stripe_payment_intent_id) {
    return { ok: false, error: "This Stripe sale has no settled payment to refund", status: 400 };
  }

  const itemRows = await db
    .prepare(
      `SELECT id, item_type, product_id, variant_id, quantity, returned_quantity,
              unit_price_pence, line_total_pence, staff_id
       FROM sale_items WHERE sale_id = ?`
    )
    .bind(saleId)
    .all<{
      id: string; item_type: string; product_id: string | null; variant_id: string | null;
      quantity: number; returned_quantity: number; unit_price_pence: number;
      line_total_pence: number; staff_id: string | null;
    }>();
  const itemById = new Map((itemRows.results ?? []).map((i) => [i.id, i]));

  // The ledger row snapshots the rates in force when the sale was made —
  // reverse commission at THOSE rates, not today's.
  const ledgerRow = await db
    .prepare(
      `SELECT commission_rate, retail_commission_rate, commission_bearer
       FROM bw_commission_ledger WHERE sale_id = ? AND commission_amount_pence >= 0 LIMIT 1`
    )
    .bind(saleId)
    .first<{ commission_rate: number; retail_commission_rate: number; commission_bearer: string }>();
  const commissionRate = Number(ledgerRow?.commission_rate ?? 0.1);
  const retailCommissionRate = Number(ledgerRow?.retail_commission_rate ?? commissionRate);
  const commissionBearer = ledgerRow?.commission_bearer ?? "shop";

  // Validate + price the requested lines.
  const seen = new Set<string>();
  const priced: Array<{
    item: (typeof itemRows.results)[number]; qty: number; restock: boolean; refundPence: number;
  }> = [];
  let refundServicesPence = 0;
  let refundRetailPence = 0;
  // A line's share of the sale-level discount, pro-rata.
  const discountShare = (lineTotalPence: number): number =>
    sale.subtotal_pence > 0 ? Math.round((sale.discount_pence * lineTotalPence) / sale.subtotal_pence) : 0;
  for (const line of linesIn) {
    const item = line.sale_item_id ? itemById.get(line.sale_item_id) : undefined;
    if (!item) return { ok: false, error: "Unknown sale item", status: 400 };
    if (seen.has(item.id)) return { ok: false, error: "Duplicate line for the same item", status: 400 };
    seen.add(item.id);
    const qty = line.quantity ?? 0;
    if (!Number.isInteger(qty) || qty < 1 || qty > item.quantity - item.returned_quantity) {
      return { ok: false, error: `Invalid quantity: ${item.quantity - item.returned_quantity} returnable on that line`, status: 400 };
    }
    const refundPence = Math.round(((item.line_total_pence - discountShare(item.line_total_pence)) * qty) / item.quantity);
    if (item.item_type === "service") refundServicesPence += refundPence;
    else refundRetailPence += refundPence;
    priced.push({
      item,
      qty,
      restock: item.item_type === "product" && item.product_id !== null && line.restock !== false,
      refundPence,
    });
  }

  const depositCreditPence = Number(sale.deposit_credit_pence);
  let refundPence: number;
  let tillParts: TillParts | null = null;
  if (depositCreditPence > 0) {
    // A booking sale. Its deposit was paid online, so it is not the till's to
    // give back: each part refunds at most what the till took for it (see
    // tillRefundRoom), and the commission reversed is on the money that
    // actually comes back.
    const room = await tillRefundRoom(db, shopId, saleId, sale, itemRows.results ?? []);
    tillParts = room.tillParts;
    const bounded = boundToWhole(
      Math.min(refundServicesPence, room.remaining.servicesPence),
      Math.min(refundRetailPence, room.remaining.retailPence),
      room.wholeRemainingPence
    );
    refundServicesPence = bounded.servicesPence;
    refundRetailPence = bounded.retailPence;
    trimPart(priced, true, refundServicesPence);
    trimPart(priced, false, refundRetailPence);
    refundPence = refundServicesPence + refundRetailPence;
  } else {
    // A sale that credited no deposit is priced exactly as before.
    const refundable = sale.subtotal_pence - sale.discount_pence - sale.refunded_pence;
    refundPence = Math.min(refundServicesPence + refundRetailPence, Math.max(0, refundable));
  }
  if (refundPence <= 0) {
    return { ok: false, error: "Nothing left to refund on this sale", status: 400 };
  }
  const commissionReversalPence =
    calculateCommissionPence(refundServicesPence, commissionRate).commission_pence +
    calculateCommissionPence(refundRetailPence, retailCommissionRate).commission_pence;
  // The customer paid the commission on top when the shop passes it through —
  // give their share back too.
  const customerRefundPence =
    refundPence + (commissionBearer === "customer" ? commissionReversalPence : 0);

  return {
    ok: true,
    sale,
    priced,
    refundPence,
    refundServicesPence,
    refundRetailPence,
    commissionReversalPence,
    customerRefundPence,
    commissionRate,
    retailCommissionRate,
    commissionBearer,
    tillParts,
  };
}

r.post("/:shopId/sales/:saleId/refund", async (c) => {
  const shopId = c.req.param("shopId");
  const saleId = c.req.param("saleId");
  const db = c.env.DB;
  const user = getUser(c);
  if (user.role !== "admin" && user.role !== "developer") {
    return c.json({ success: false, error: "Admin role required" }, 403);
  }

  // A refund acts only on a pending refund request for THIS sale: the lines
  // and the reason are the request's, never ones sent with the approval.
  const body = await readJsonObject<{ refund_request_id?: string }>(c.req);
  if (!body) {
    return c.json({ success: false, error: "Invalid JSON" }, 400);
  }
  const requestId = typeof body.refund_request_id === "string" ? body.refund_request_id.trim() : "";
  if (!requestId) {
    return c.json({ success: false, error: REQUEST_REQUIRED_MESSAGE }, 400);
  }
  const refundRequest = await getRefundRequest(db, shopId, requestId);
  if (!refundRequest || refundRequest.kind !== "sale" || refundRequest.sale_id !== saleId) {
    return c.json({ success: false, error: "Refund request not found" }, 404);
  }
  // Said first, so a decided request reads as decided rather than as a
  // complaint about quantities that its own approval already returned.
  if (refundRequest.status === "approved" || refundRequest.status === "declined") {
    return c.json(
      {
        success: false,
        error:
          refundRequest.status === "approved"
            ? "This refund request was already approved"
            : "This refund request was declined",
      },
      409
    );
  }
  if (selfApprovalBlocked(refundRequest, user.sub)) {
    return c.json({ success: false, error: SELF_APPROVAL_MESSAGE }, 403);
  }

  const pricedRefund = await priceSaleRefund(db, shopId, saleId, parseRefundLines(refundRequest.lines_json));
  if (!pricedRefund.ok) {
    return c.json({ success: false, error: pricedRefund.error }, pricedRefund.status);
  }
  const {
    sale,
    priced,
    refundPence,
    refundServicesPence,
    refundRetailPence,
    commissionReversalPence,
    customerRefundPence,
    commissionRate,
    retailCommissionRate,
    commissionBearer,
    tillParts,
  } = pricedRefund;

  // Claim the request before any money moves: two approvals of one request
  // cannot both reach the refund below.
  const claimed = await claimRefundRequest(db, {
    shopId,
    requestId,
    kind: "sale",
    targetId: saleId,
    approverId: user.sub,
    evidence: c.env.AUDIT_ARCHIVE,
  });
  if (!claimed.ok) {
    return c.json({ success: false, error: claimed.error }, claimed.status);
  }

  // Audit (Plan 3, pattern T): everything from the return claim to the
  // response runs inside `run`, so a lost claim (409) records refused and a
  // Stripe failure (502) records failed. The body below is the original, not
  // re-indented. `sale.shop_id` is the resolved id from the row read above.
  // `finalizeFailed`: Stripe refunded and the return is on record, but its
  // refund id and restock could not be saved (details only).
  let finalizeFailed = false;
  try {
    const res = await auditFor(c).run(
      { action: "payment.refund.issue", shopId: sale.shop_id, entityType: "sale", entityId: saleId },
      async (): Promise<Response> => {
  // Atomic claim on the returnable quantities: a concurrent refund of the
  // same line loses (its guarded UPDATE matches 0 rows) and is compensated.
  const claims = await db.batch(
    priced.map(({ item, qty }) =>
      db
        .prepare(
          "UPDATE sale_items SET returned_quantity = returned_quantity + ? WHERE id = ? AND quantity - returned_quantity >= ?"
        )
        .bind(qty, item.id, qty)
    )
  );
  const lost = claims.some((r) => (r.meta?.changes ?? 0) !== 1);
  if (lost) {
    const won = priced
      .filter((_, i) => (claims[i]?.meta?.changes ?? 0) === 1)
      .map(({ item, qty }) =>
        db.prepare("UPDATE sale_items SET returned_quantity = returned_quantity - ? WHERE id = ?").bind(qty, item.id)
      );
    // D1 rejects an empty batch ("No SQL statements detected"), which turned a
    // total loss (no line claimed) into a 500 instead of the 409 below.
    if (won.length > 0) await db.batch(won);
    return c.json({ success: false, error: "Another refund touched this sale. Reload and try again." }, 409);
  }

  const returnId = crypto.randomUUID();
  const isStripe = sale.tender_type === "stripe";
  const refundTxId = crypto.randomUUID();
  const ledgerRowId = crypto.randomUUID();
  const lines = priced.map((p) => ({ ...p, rowId: crypto.randomUUID() }));
  const releaseClaims = (): D1PreparedStatement[] =>
    priced.map(({ item, qty }) =>
      db.prepare("UPDATE sale_items SET returned_quantity = returned_quantity - ? WHERE id = ?").bind(qty, item.id)
    );
  const restockStatements = (line: (typeof lines)[number]): D1PreparedStatement[] =>
    line.restock && line.item.product_id
      ? stockMovementStatements(db, {
          shopId,
          productId: line.item.product_id,
          variantId: line.item.variant_id,
          type: "return",
          quantityDelta: line.qty,
          unitCostPence: null,
          referenceType: "sale_return",
          referenceId: returnId,
          staffId: line.item.staff_id,
          note: "Customer return",
        })
      : [];

  // Record the return BEFORE any money moves, for every tender. The first
  // statement is the guard: it writes NULL into the NOT NULL sales.status
  // (migration 035) unless the sale is still 'completed', so a void, dispute
  // or full refund that landed after the checks above rolls the whole record
  // back. A Stripe return starts 'pending' with no refund id yet. If
  // charge.refunded arrives before this request finishes, it finds this
  // return and completes it, rather than booking the same money a second time
  // as a dashboard refund. Record-only tenders settle here (the shop hands the
  // cash back), restock included; a Stripe return restocks once Stripe has
  // accepted the refund.
  //
  // The guard also reads refunded_pence as it stands, not as the checks above
  // read it, so a concurrent refund of other lines can neither push the sale
  // past what the till took (its total less any deposit credit: rolled back,
  // 409) nor leave a record-only sale that this refund completes still
  // 'completed' (it flips to 'refunded' here). A booking sale that credited a
  // deposit never reaches that flip from the till: its deposit part stays
  // paid. Stripe sales flip on charge.refunded, as before.
  const record: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE sales SET status = CASE
           WHEN status = 'completed' AND refunded_pence + ?1 <= subtotal_pence - discount_pence - deposit_credit_pence
           THEN CASE WHEN ?2 = 1 AND refunded_pence + ?1 >= subtotal_pence - discount_pence THEN 'refunded' ELSE 'completed' END
           ELSE NULL END,
           refunded_pence = refunded_pence + ?1
         WHERE id = ?3 AND shop_id = ?4`
      )
      .bind(refundPence, isStripe ? 0 : 1, saleId, shopId),
    db
      .prepare(
        `INSERT INTO sale_returns (id, shop_id, sale_id, refund_pence, commission_reversal_pence,
           tender_type, status, stripe_refund_id, reason, created_by, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .bind(
        returnId,
        shopId,
        saleId,
        refundPence,
        commissionReversalPence,
        sale.tender_type,
        isStripe ? "pending" : "completed",
        refundRequest.reason.slice(0, 500),
        user.sub,
        isStripe ? null : new Date().toISOString()
      ),
  ];
  for (const line of lines) {
    const restockNow = !isStripe && line.restock;
    record.push(
      db
        .prepare(
          `INSERT INTO sale_return_items (id, return_id, shop_id, sale_item_id, quantity, refund_pence, restocked)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(line.rowId, returnId, shopId, line.item.id, line.qty, line.refundPence, restockNow ? 1 : 0)
    );
    if (restockNow) record.push(...restockStatements(line));
  }
  // On a booking sale, each part's refunds stay within what the till took for
  // it (priceSaleRefund's tillParts) as well. A second guard, after this
  // refund's lines so their own figures count: it writes NULL into the NOT
  // NULL sales.status unless both parts still fit, so a refund of another line
  // of the same part that recorded after this one was priced rolls this one
  // back (409). Sales that credited no deposit have no such statement.
  if (tillParts) {
    record.push(
      db
        .prepare(
          `UPDATE sales SET status = NULL
            WHERE id = ?1 AND shop_id = ?2
              AND (${refundedPartSql("services")} > ?3 OR ${refundedPartSql("retail")} > ?4)`
        )
        .bind(saleId, shopId, tillParts.servicesPence, tillParts.retailPence)
    );
  }
  // Compensating ledger row: negative amounts at the sale's snapshot rates.
  // 'pending' matches the sale flow — record-only commission is owed (netted
  // off), Stripe flips to 'transferred' when charge.refunded confirms the fee
  // actually came back.
  record.push(
    db
      .prepare(
        `INSERT INTO bw_commission_ledger (id, shop_id, business_day_id, booking_id, sale_id,
           services_amount_pence, retail_amount_pence, commission_rate, retail_commission_rate,
           commission_amount_pence, commission_bearer, status)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'pending')`
      )
      .bind(
        ledgerRowId,
        shopId,
        sale.business_day_id,
        saleId,
        -refundServicesPence,
        -refundRetailPence,
        commissionRate,
        retailCommissionRate,
        -commissionReversalPence,
        commissionBearer
      ),
    db
      .prepare(
        `INSERT INTO bw_transactions (id, booking_id, sale_id, shop_id, type, amount_pence, status, stripe_id)
         VALUES (?, NULL, ?, ?, 'refund', ?, ?, NULL)`
      )
      .bind(refundTxId, saleId, shopId, customerRefundPence, isStripe ? "pending" : "completed"),
    // Read back in the same transaction: the answer's fully_refunded is the
    // sale as this refund left it, not as the checks above read it.
    db.prepare("SELECT refunded_pence, subtotal_pence, discount_pence FROM sales WHERE id = ?").bind(saleId)
  );
  let fullyRefunded: boolean;
  try {
    const results = await db.batch(record);
    const after = results[results.length - 1]?.results?.[0] as
      | { refunded_pence: number; subtotal_pence: number; discount_pence: number }
      | undefined;
    fullyRefunded = after
      ? Number(after.refunded_pence) >= Number(after.subtotal_pence) - Number(after.discount_pence)
      : false;
  } catch (e) {
    const now = await db
      .prepare(
        "SELECT status, refunded_pence, subtotal_pence, discount_pence, deposit_credit_pence FROM sales WHERE id = ? AND shop_id = ? LIMIT 1"
      )
      .bind(saleId, shopId)
      .first<{
        status: string; refunded_pence: number; subtotal_pence: number; discount_pence: number;
        deposit_credit_pence: number;
      }>();
    await db.batch(releaseClaims());
    // The same two limits the guards hold, read afresh (this refund's own
    // record rolled back, so it is not in them).
    let pastAPart = false;
    if (now && tillParts) {
      const done = await refundedByPart(db, shopId, saleId);
      pastAPart =
        done.servicesPence + refundServicesPence > tillParts.servicesPence ||
        done.retailPence + refundRetailPence > tillParts.retailPence;
    }
    if (
      now &&
      (now.status !== "completed" ||
        pastAPart ||
        Number(now.refunded_pence) + refundPence >
          Number(now.subtotal_pence) - Number(now.discount_pence) - Number(now.deposit_credit_pence))
    ) {
      return c.json({ success: false, error: "This sale changed while refunding. Reload and try again." }, 409);
    }
    throw e;
  }

  if (isStripe) {
    let stripeRefundId: string | null = null;
    let stripeError: unknown = null;
    try {
      const refund = await createRefund({
        secret: c.env.STRIPE_SECRET_KEY,
        paymentIntentId: sale.stripe_payment_intent_id!,
        amountPence: customerRefundPence,
        metadata: { saleId, returnId, shopId, type: "sale_refund" },
        idempotencyKey: `refund:${returnId}`,
      });
      stripeRefundId = refund.id;
    } catch (e) {
      stripeError = e;
      reportError("sale.refund_stripe", e, { shopId, saleId, returnId });
      // A 5xx or a network failure is ambiguous: the refund may have gone
      // through. Ask Stripe before undoing anything, so a cashier's retry can
      // never refund the same units twice. A refusal (4xx) certainly did nothing.
      if (!isDefiniteStripeRefusal(e)) {
        try {
          const refunds = await listRefundsForPaymentIntent(c.env.STRIPE_SECRET_KEY, sale.stripe_payment_intent_id!);
          stripeRefundId = refunds.find((r) => r.metadata.returnId === returnId)?.id || null;
        } catch (lookupErr) {
          reportError("sale.refund_lookup", lookupErr, { shopId, saleId, returnId });
        }
      }
    }
    if (!stripeRefundId) {
      // Nothing was refunded (or Stripe could not say, which is treated as
      // nothing, as before): remove the record and give the claimed
      // quantities back. If an unrelated charge.refunded counted this return
      // towards a full refund meanwhile, the sale goes back to completed.
      await db.batch([
        db.prepare("DELETE FROM sale_return_items WHERE return_id = ?").bind(returnId),
        db.prepare("DELETE FROM sale_returns WHERE id = ?").bind(returnId),
        db.prepare("DELETE FROM bw_commission_ledger WHERE id = ?").bind(ledgerRowId),
        db.prepare("DELETE FROM bw_transactions WHERE id = ?").bind(refundTxId),
        db.prepare("UPDATE sales SET refunded_pence = refunded_pence - ? WHERE id = ?").bind(refundPence, saleId),
        db
          .prepare(
            "UPDATE sales SET status = 'completed' WHERE id = ? AND status = 'refunded' AND refunded_pence < subtotal_pence - discount_pence"
          )
          .bind(saleId),
        ...releaseClaims(),
      ]);
      return c.json(
        { success: false, error: stripeError instanceof Error ? stripeError.message : "Stripe refund failed" },
        502
      );
    }

    // Stripe accepted the refund: stamp its id and restock. The money and its
    // record already stand, so a failure here is reported, not answered: the
    // return stays on record (charge.refunded completes it) and the claim
    // stays held, so a retry cannot refund the same units again.
    const finalize: D1PreparedStatement[] = [
      db.prepare("UPDATE sale_returns SET stripe_refund_id = ? WHERE id = ?").bind(stripeRefundId, returnId),
      db.prepare("UPDATE bw_transactions SET stripe_id = ? WHERE id = ?").bind(stripeRefundId, refundTxId),
    ];
    for (const line of lines) {
      if (!line.restock) continue;
      finalize.push(
        ...restockStatements(line),
        db.prepare("UPDATE sale_return_items SET restocked = 1 WHERE id = ?").bind(line.rowId)
      );
    }
    try {
      await db.batch(finalize);
    } catch (e) {
      finalizeFailed = true;
      reportError("sale.refund_finalize", e, { shopId, saleId, returnId });
    }
  }

  return c.json({
    success: true,
    data: {
      id: returnId,
      refund_pence: refundPence,
      customer_refund_pence: customerRefundPence,
      commission_reversal_pence: commissionReversalPence,
      status: isStripe ? "pending" : "completed",
      fully_refunded: fullyRefunded,
    },
  });
      },
      statusOutcome((res) =>
        res.status < 400
          ? {
              details: {
                lines: priced.length,
                refund_pence: refundPence,
                refund_request_id: requestId,
                ...(claimed.selfApproved ? { self_approved: true } : {}),
                via_stripe: sale.tender_type === "stripe",
                ...(finalizeFailed ? { finalized: false } : {}),
              },
            }
          : {}
      )
    );
    // The refund went through: the request is approved by whoever ran it.
    // Anything else gives the request back for another try.
    await settleRefundRequest(db, {
      requestId,
      reviewerId: user.sub,
      refundedPence: res.status < 400 ? customerRefundPence : null,
    }).catch((e) => reportError("sale.refund_request_settle", e, { shopId, saleId, requestId }));
    return res;
  } catch (e) {
    await settleRefundRequest(db, { requestId, reviewerId: user.sub, refundedPence: null }).catch(() => {});
    if (e instanceof AuditWriteError) return auditRefused(c);
    throw e;
  }
});

r.post("/:shopId/sales/:saleId/void", async (c) => {
  const shopId = c.req.param("shopId");
  const saleId = c.req.param("saleId");
  const db = c.env.DB;
  const user = getUser(c);
  const owner = user.role === "admin" || user.role === "developer";

  const sale = await db
    .prepare(
      "SELECT id, status, tender_type, refunded_pence, booking_id, stripe_checkout_session_id FROM sales WHERE id = ? AND shop_id = ? LIMIT 1"
    )
    .bind(saleId, shopId)
    .first<VoidableSale & { id: string; stripe_checkout_session_id: string | null }>();
  // Staff may cancel only an unpaid QR payment for a booking (staffMayVoid);
  // anything else, a sale that does not exist included, stays admin-only.
  // The flip below re-checks pending in its own batch, so a payment that
  // settles meanwhile is not voided.
  if (!owner && !(sale && staffMayVoid(sale))) {
    return c.json({ success: false, error: "Admin role required" }, 403);
  }
  if (!sale) {
    return c.json({ success: false, error: "Sale not found" }, 404);
  }
  const refusal = voidRefusal(sale);
  if (refusal) {
    return c.json({ success: false, error: refusal }, 400);
  }

  // Audit (Plan 3, pattern T): from the guarded flip to the response. The
  // status change is recorded only when this request's flip won the claim.
  // `sale` was read WHERE shop_id = shopId, so shopId is a resolved id.
  // A lost flip (a concurrent void, a settle that made a Stripe sale paid, or
  // a refund) never answers success: it answers what a fresh read finds and
  // is recorded refused, not_voidable.
  let flip: { claimed: boolean; before: string | null } = { claimed: false, before: null };
  try {
    return await auditFor(c).run(
      { action: "pos.void", shopId, entityType: "sale", entityId: saleId },
      async (): Promise<Response> => {
        flip = await voidSale(db, shopId, saleId, null);
        if (flip.claimed) {
          // A pending Stripe sale's QR Checkout stays payable for Stripe's
          // default 24 hours: close it, best effort, so nobody pays for a sale
          // that no longer exists.
          if (flip.before === "pending" && sale.tender_type === "stripe") {
            await expireSessionBestEffort(c.env.STRIPE_SECRET_KEY, sale.stripe_checkout_session_id, { saleId });
          }
          return c.json({ success: true });
        }
        const now = await db
          .prepare("SELECT status, tender_type, refunded_pence, booking_id FROM sales WHERE id = ? AND shop_id = ? LIMIT 1")
          .bind(saleId, shopId)
          .first<VoidableSale>();
        const found = now ? voidRefusal(now) : null;
        return found
          ? c.json({ success: false, error: found }, 400)
          : c.json({ success: false, error: "This sale changed while voiding. Reload and try again." }, 409);
      },
      statusOutcome((res) => {
        if (!flip.claimed) return { reason: "not_voidable" };
        return res.status < 400 ? { changes: { status: [flip.before, "voided"] as [unknown, unknown] } } : {};
      })
    );
  } catch (e) {
    if (e instanceof AuditWriteError) return auditRefused(c);
    throw e;
  }
});

export default r;
