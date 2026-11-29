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
}

export type BookingQuoteResult =
  | { ok: true; quote: BookingQuote }
  | { ok: false; status: 400 | 404 | 409; error: string };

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

  const liveSale = await db
    .prepare(
      `SELECT id FROM sales
       WHERE booking_id = ? AND shop_id = ? AND status IN ('pending','completed','refunded','disputed') LIMIT 1`
    )
    .bind(bookingId, shopId)
    .first<{ id: string }>();
  if (liveSale) return refuse(409, ALREADY_PAID_MESSAGE);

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

  return {
    ok: true,
    quote: {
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
