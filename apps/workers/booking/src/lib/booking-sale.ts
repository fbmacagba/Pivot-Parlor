/**
 * Quoting a booking for the till (take payment on a booking).
 *
 * Read-only: works out the booked service line at the price agreed at
 * booking time and the deposit credit the server will allow, or the reason
 * the booking cannot be paid at the till. Money is integer pence.
 */
import type { ResolvedLine } from "./sales-core.js";

export const NOT_FOUND_MESSAGE = "Booking not found";
export const NOT_OPEN_MESSAGE = "This booking is not open, so payment cannot be taken for it.";
export const ALREADY_PAID_MESSAGE = "A payment for this booking is already recorded or in progress.";
export const LEGACY_HOLD_MESSAGE =
  "This booking holds a card hold from the old deposit flow. Complete it with Mark as completed.";

export const DEPOSIT_NEEDS_CHECKING = "This booking's deposit record needs checking before payment can be taken.";

export const DISCOUNT_BELOW_DEPOSIT = "The discount cannot take the total below the deposit already paid.";

export const DEPOSIT_CHANGED = "The deposit changed while payment was being taken. Open Take payment again.";

export type DepositNote = "none" | "credited" | "refunded" | "disputed";

export interface BookingQuote {
  bookingId: string;
  status: "confirmed" | "in_progress";
  customerName: string | null;
  customerEmail: string | null;
  bookingDate: string;
  startTime: string;
  staffId: string | null;
  /** The booked service at bookings.amount_pence, quantity 1. */
  baseLine: ResolvedLine;
  depositCreditPence: number;
  depositNote: DepositNote;
  /** bw_booking_state.deposit_application_fee_pence when credited, else 0. */
  depositFeePaidPence: number;
  /** The shop's commission terms, for the till's service-fee line. */
  commissionBearer: string;
  commissionRate: number;
  retailCommissionRate: number;
}

export interface CommissionTerms {
  commissionBearer: string;
  commissionRate: number;
  retailCommissionRate: number;
}

/** The shop's commission terms from its `shops` and `shop_settings` rows,
 *  with the defaults the sale route has always used. One reader for the sale
 *  and the quote, so the till's fee and the sale's fee cannot drift apart. */
export function commissionTermsFrom(
  shopRow: { commission_rate: number; retail_commission_rate: number } | null | undefined,
  settings: { commission_bearer: string } | null | undefined
): CommissionTerms {
  const commissionRate = Number(shopRow?.commission_rate ?? 0.1);
  return {
    commissionBearer: settings?.commission_bearer ?? "shop",
    commissionRate,
    retailCommissionRate: Number(shopRow?.retail_commission_rate ?? commissionRate),
  };
}

export type BookingQuoteResult =
  | { ok: true; quote: BookingQuote }
  | {
      ok: false;
      status: 400 | 404 | 409;
      error: string;
      /** Set when the booking is held by an unpaid Stripe QR sale: that sale's id. */
      pendingSaleId?: string;
    };

interface BookingRow {
  id: string;
  status: string;
  staff_id: string | null;
  service_id: string;
  amount_pence: number | null;
  customer_name: string | null;
  customer_email: string | null;
  booking_date: string;
  start_time: string;
  service_name: string | null;
}

interface StateRow {
  deposit_amount_pence: number | null;
  deposit_paid_at: string | null;
  deposit_application_fee_pence: number | null;
  stripe_payment_intent_id: string | null;
}

const refuse = (status: 400 | 404 | 409, error: string): BookingQuoteResult => ({ ok: false, status, error });

/** The sale statuses that hold a booking: a pending, completed, refunded or
 *  disputed sale (a voided one does not). One list for the pre-check and the
 *  in-batch guard below, so the two cannot drift apart. */
const LIVE_SALE_STATUSES_SQL = "('pending','completed','refunded','disputed')";

/** The sale in LIVE_SALE_STATUSES_SQL that holds the booking, or null. */
async function liveSaleOf(
  db: D1Database,
  shopId: string,
  bookingId: string
): Promise<{ id: string; status: string; tender_type: string } | null> {
  return db
    .prepare(
      `SELECT id, status, tender_type FROM sales
       WHERE booking_id = ? AND shop_id = ? AND status IN ${LIVE_SALE_STATUSES_SQL}
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<{ id: string; status: string; tender_type: string }>();
}

/** One live sale per booking: a sale in LIVE_SALE_STATUSES_SQL already
 *  holds it. */
export async function hasLiveSale(db: D1Database, shopId: string, bookingId: string): Promise<boolean> {
  return (await liveSaleOf(db, shopId, bookingId)) !== null;
}

export const DEPOSIT_IN_SALE_MESSAGE =
  "This deposit was counted in a sale. Refund the sale from the Sales page, or refund the deposit in the Stripe dashboard.";

/** The sale statuses in which a booking sale has counted the deposit: the
 *  money for it moved (a live sale that is no longer pending). A pending QR
 *  sale has not: refunding the deposit meanwhile leaves its booking not
 *  completable, so a payment that lands later is voided and refunded. */
const DEPOSIT_COUNTED_STATUSES_SQL = "('completed','refunded','disputed')";

/** True when a sale on booking ?bookingId counted its deposit
 *  (deposit_credit_pence > 0). Such a deposit is not refunded through the
 *  app: the sale's own till refund is capped below it, and the deposit part
 *  is refunded in the Stripe dashboard. The deposit transaction's sale_id
 *  stays NULL for these sales (spec "What is recorded"), so it cannot tell. */
export async function depositCountedInSale(db: D1Database, shopId: string, bookingId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM sales
       WHERE booking_id = ? AND shop_id = ? AND deposit_credit_pence > 0
         AND status IN ${DEPOSIT_COUNTED_STATUSES_SQL} LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<{ id: string }>();
  return row !== null;
}

/** The one-live-sale rule inside a sale's own batch, placed before its
 *  INSERT: it writes NULL into the NOT NULL sales.status (migration 035) of
 *  any live sale the booking already has, which rolls the whole batch back.
 *  So a sale recorded after this one's quote was read still wins, and this
 *  one is never recorded beside it. */
export function liveSaleGuardStatement(db: D1Database, shopId: string, bookingId: string): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE sales SET status = NULL
       WHERE booking_id = ? AND shop_id = ? AND status IN ${LIVE_SALE_STATUSES_SQL}`
    )
    .bind(bookingId, shopId);
}

/** True while booking ?1 of shop ?2 can still be completed by a sale: it is
 *  open (confirmed or in_progress) and, when ?3 = 1 (the sale credits a
 *  deposit), the booking's deposit, the latest booking-only deposit
 *  transaction as the quote reads it, is still `captured`. A condition on the
 *  bookings table, shared by the till's claim and the webhook's settlement of
 *  a QR sale, so the two can never mean different things by it. */
export const BOOKING_COMPLETABLE_SQL = `bookings.id = ?1 AND bookings.shop_id = ?2
           AND bookings.status IN ('confirmed', 'in_progress')
           AND (?3 = 0 OR EXISTS (
             SELECT 1 FROM (
               SELECT status, sale_id FROM bw_transactions
               WHERE booking_id = ?1 AND shop_id = ?2 AND type = 'deposit'
               ORDER BY created_at DESC, rowid DESC LIMIT 1
             ) AS deposit
             WHERE deposit.status = 'captured' AND deposit.sale_id IS NULL
           ))`;

/** BOOKING_COMPLETABLE_SQL read on its own (no claim). */
export async function bookingCompletable(
  db: D1Database,
  shopId: string,
  bookingId: string,
  requireCapturedDeposit: boolean
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM bookings WHERE ${BOOKING_COMPLETABLE_SQL} LIMIT 1`)
    .bind(bookingId, shopId, requireCapturedDeposit ? 1 : 0)
    .first<{ ok: number }>();
  return row !== null;
}

export async function quoteBookingSale(db: D1Database, shopId: string, bookingId: string): Promise<BookingQuoteResult> {
  const booking = await db
    .prepare(
      `SELECT b.id, b.status, b.staff_id, b.service_id, b.amount_pence, b.customer_name, b.customer_email,
              b.booking_date, b.start_time, s.name AS service_name
       FROM bookings b LEFT JOIN services s ON s.id = b.service_id
       WHERE b.id = ? AND b.shop_id = ? LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<BookingRow>();
  if (!booking) return refuse(404, NOT_FOUND_MESSAGE);
  if (booking.status !== "confirmed" && booking.status !== "in_progress") return refuse(400, NOT_OPEN_MESSAGE);

  const live = await liveSaleOf(db, shopId, bookingId);
  if (live) {
    // An unpaid QR payment holds the booking: named, so the till can offer
    // to cancel it (staffMayVoid) and take the payment another way.
    const waiting = live.status === "pending" && live.tender_type === "stripe";
    return { ok: false, status: 409, error: ALREADY_PAID_MESSAGE, ...(waiting ? { pendingSaleId: live.id } : {}) };
  }

  const state = await db
    .prepare(
      `SELECT deposit_amount_pence, deposit_paid_at, deposit_application_fee_pence, stripe_payment_intent_id
       FROM bw_booking_state WHERE booking_id = ? AND shop_id = ? LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<StateRow>();
  const depositTx = await db
    .prepare(
      `SELECT status FROM bw_transactions
       WHERE booking_id = ? AND shop_id = ? AND type = 'deposit'
       ORDER BY created_at DESC, rowid DESC LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<{ status: string }>();

  if (state?.stripe_payment_intent_id && !state.deposit_paid_at && depositTx?.status === "pending") {
    return refuse(400, LEGACY_HOLD_MESSAGE);
  }

  // The booking says the deposit was paid but its transaction does not agree:
  // quoting full price would overcharge, so a person must look at it first.
  const txStatus = depositTx?.status;
  if (state?.deposit_paid_at && txStatus !== "captured" && txStatus !== "refunded" && txStatus !== "disputed") {
    return refuse(409, DEPOSIT_NEEDS_CHECKING);
  }

  let depositNote: DepositNote = "none";
  let depositCreditPence = 0;
  let depositFeePaidPence = 0;
  if (depositTx?.status === "refunded") {
    depositNote = "refunded";
  } else if (depositTx?.status === "disputed") {
    depositNote = "disputed";
  } else if (depositTx?.status === "captured" && state?.deposit_paid_at) {
    depositNote = "credited";
    depositCreditPence = Number(state.deposit_amount_pence ?? 0);
    depositFeePaidPence = Number(state.deposit_application_fee_pence ?? 0);
  }

  // The price agreed at booking time (post-promo) lives on bookings.amount_pence.
  const basePricePence = Number(booking.amount_pence ?? 0);
  const baseLine: ResolvedLine = {
    item_type: "service",
    service_id: booking.service_id,
    product_id: null,
    variant_id: null,
    name: booking.service_name ?? "Service",
    quantity: 1,
    unit_price_pence: basePricePence,
    cost_price_pence: 0,
    line_total_pence: basePricePence,
    staff_id: booking.staff_id,
    decrements_stock: false,
  };

  const shopRow = await db
    .prepare("SELECT commission_rate, retail_commission_rate FROM shops WHERE id = ?")
    .bind(shopId)
    .first<{ commission_rate: number; retail_commission_rate: number }>();
  const settings = await db
    .prepare("SELECT commission_bearer FROM shop_settings WHERE shop_id = ? LIMIT 1")
    .bind(shopId)
    .first<{ commission_bearer: string }>();

  return {
    ok: true,
    quote: {
      ...commissionTermsFrom(shopRow, settings),
      bookingId: booking.id,
      status: booking.status,
      customerName: booking.customer_name,
      customerEmail: booking.customer_email,
      bookingDate: booking.booking_date,
      startTime: booking.start_time,
      staffId: booking.staff_id,
      baseLine,
      depositCreditPence,
      depositNote,
      depositFeePaidPence,
    },
  };
}

/** Statements that complete an open booking for a sale. The first is the
 *  guarded flip (confirmed|in_progress -> completed, BOOKING_COMPLETABLE_SQL);
 *  callers check its changes === 1. With `requireCapturedDeposit` (the sale
 *  credits a deposit) the flip also needs the booking's deposit, the latest
 *  booking-only deposit transaction as the quote reads it, to be still
 *  `captured`, so a deposit refunded or disputed after the quote is never
 *  credited.
 *
 *  The statements after it are not guarded: they must commit only once the
 *  flip has changed the booking. The till sale runs the flip on its own as
 *  the claim and puts the rest in the sale's batch; the webhook settling a QR
 *  sale puts all of them in a batch whose first statement aborts it unless
 *  the same condition holds. They write the sale's
 *  total and commission to the booking, and stamp total_amount_pence and
 *  completed_at in bw_booking_state, creating the row for a booking that
 *  has none yet (as check-in does). The deposit transaction is left as it
 *  is: it stays a booking-only row (spec "What is recorded"). */
export function completeBookingStatements(
  db: D1Database,
  a: {
    shopId: string;
    bookingId: string;
    totalPence: number;
    commissionPence: number;
    nowIso: string;
    requireCapturedDeposit: boolean;
  }
): D1PreparedStatement[] {
  return [
    db
      .prepare(`UPDATE bookings SET status = 'completed' WHERE ${BOOKING_COMPLETABLE_SQL}`)
      .bind(a.bookingId, a.shopId, a.requireCapturedDeposit ? 1 : 0),
    db
      .prepare("UPDATE bookings SET amount_pence = ?, commission_pence = ? WHERE id = ? AND shop_id = ?")
      .bind(a.totalPence, a.commissionPence, a.bookingId, a.shopId),
    db
      .prepare(
        `INSERT INTO bw_booking_state (booking_id, shop_id, total_amount_pence, completed_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(booking_id) DO UPDATE SET
           total_amount_pence = excluded.total_amount_pence,
           completed_at = COALESCE(bw_booking_state.completed_at, excluded.completed_at),
           updated_at = excluded.updated_at
         WHERE bw_booking_state.shop_id = excluded.shop_id`
      )
      .bind(a.bookingId, a.shopId, a.totalPence, a.nowIso, a.nowIso),
  ];
}

/** The answer for a claim (the guarded flip) that changed nothing, read
 *  afresh: another sale holds the booking (a double press), the booking is no
 *  longer payable (the quote's own refusal), or it is still open and so the
 *  deposit the quote credited changed meanwhile. */
export async function lostClaimRefusal(
  db: D1Database,
  shopId: string,
  bookingId: string
): Promise<{ status: 400 | 404 | 409; error: string }> {
  if (await hasLiveSale(db, shopId, bookingId)) return { status: 409, error: ALREADY_PAID_MESSAGE };
  const again = await quoteBookingSale(db, shopId, bookingId);
  if (!again.ok) return { status: again.status, error: again.error };
  return { status: 409, error: DEPOSIT_CHANGED };
}
