/**
 * The till in booking mode: what a booking sale charges, worked out as the
 * sales API does (POST /:shopId/sales with booking_id). Pure, so it is tested
 * directly.
 */
import { computeCommission } from "@repo/utils";
import { bookingClock } from "~/components/staff/BookingRow";
import type { PosBooking } from "~/lib/pos";
import { posTotals } from "./posTotals";

export interface BookingTotals {
  /** The booked service plus any extras, before discount. */
  subtotalPence: number;
  discountPence: number | null;
  tipPence: number | null;
  /** The service fee a customer-bears shop adds to the sale (0 when the shop bears it). */
  serviceFeePence: number;
  /** Subtotal less discount plus tip plus the service fee. null while a field is unreadable or the discount is too large. */
  totalPence: number | null;
  depositCreditPence: number;
  /** What is taken now: the total less the deposit. null whenever the total is. */
  dueNowPence: number | null;
  discountError?: string;
  tipError?: string;
}

/** The sales API's own wording (DISCOUNT_BELOW_DEPOSIT in the booking worker). */
const DISCOUNT_BELOW_DEPOSIT = "The discount cannot take the total below the deposit already paid.";

/**
 * Like posTotals, with the booked service in the subtotal and the deposit
 * taken off the total. The API refuses a discount that leaves less than the
 * deposit, and so does this. A shop whose customer bears the commission has
 * the service fee added: the same computeCommission the booking worker calls,
 * on the same amounts, so the figure here is the one the sale records.
 */
export function bookingTotals(
  booking: PosBooking,
  /** The extras in the cart, split as the sale splits them for commission. */
  extras: { servicesPence: number; retailPence: number },
  discountInput: string,
  tipInput: string,
): BookingTotals {
  const servicesPence = booking.base_price_pence + extras.servicesPence;
  const subtotalPence = servicesPence + extras.retailPence;
  const base = posTotals(subtotalPence, discountInput, tipInput);
  const depositCreditPence = booking.deposit_credit_pence;

  let { totalPence, discountError } = base;
  if (base.discountPence !== null && !discountError && subtotalPence - base.discountPence < depositCreditPence) {
    discountError = DISCOUNT_BELOW_DEPOSIT;
    totalPence = null;
  }
  // A shop that bears the commission adds no fee, and the quote sends no rates for it.
  let serviceFeePence = 0;
  if (totalPence !== null && base.discountPence !== null && booking.commission_bearer === "customer") {
    serviceFeePence = computeCommission({
      servicesPence,
      retailPence: extras.retailPence,
      discountPence: base.discountPence,
      commissionRate: booking.commission_rate ?? 0,
      retailCommissionRate: booking.retail_commission_rate ?? 0,
    }).commissionPence;
    totalPence += serviceFeePence;
  }
  return {
    subtotalPence,
    discountPence: base.discountPence,
    tipPence: base.tipPence,
    serviceFeePence,
    totalPence,
    depositCreditPence,
    dueNowPence: totalPence === null ? null : totalPence - depositCreditPence,
    discountError,
    tipError: base.tipError,
  };
}

/** The row that says what happened to the deposit, or null when there was none. */
export function depositLine(booking: PosBooking): { label: string; amountPence: number } | null {
  switch (booking.deposit_note) {
    case "credited":
      return { label: "Deposit already paid", amountPence: booking.deposit_credit_pence };
    case "refunded":
      return { label: "The deposit was refunded", amountPence: 0 };
    case "disputed":
      return { label: "The deposit is disputed with the customer's bank", amountPence: 0 };
    default:
      return null;
  }
}

/** "Tue 2 Dec" for a booking's YYYY-MM-DD date; the date as given when it does not parse. */
export function bookingDayLabel(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return date;
  const part = (type: Intl.DateTimeFormatPartTypes, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat("en-GB", { ...opts, timeZone: "UTC" })
      .formatToParts(d)
      .find((p) => p.type === type)?.value ?? "";
  return `${part("weekday", { weekday: "short" })} ${part("day", { day: "numeric" })} ${part("month", { month: "short" })}`;
}

/** The till's header for a booking: "Sam Carter, Tue 2 Dec, 10:00". The time
 *  reads as the staff booking pages show it (bookingClock): an online
 *  booking's instant on the London clock, a walk-in's "09:30" as written. */
export function bookingWhen(booking: PosBooking): string {
  return [
    booking.customer_name?.trim() || "the customer",
    bookingDayLabel(booking.booking_date),
    bookingClock(booking.start_time),
  ].join(", ");
}
