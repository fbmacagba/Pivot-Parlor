/**
 * What the till's after-sale screen says about a sale, and whether it offers
 * "Void sale". Kept apart from the screen so both are tested directly.
 */

/** The screen's heading for a sale in this state. */
export function saleHeading(status: string): string {
  switch (status) {
    case "completed":
      return "Sale complete";
    case "voided":
      return "Sale voided";
    case "refunded":
      return "Sale refunded";
    case "disputed":
      // The customer paid and their bank is contesting it: not "awaiting".
      return "Payment disputed";
    default:
      return "Awaiting payment";
  }
}

/**
 * Whether this sale can still be voided. Mirrors the server's rule
 * (voidRefusal in apps/workers/booking/src/lib/sale-void.ts): only a sale
 * whose money never moved, so a pending one or a completed record-only one.
 * A paid, disputed or refunded card payment is never voided.
 *
 * A COMPLETED sale that took payment on a booking is not voidable either (the
 * server answers "This sale completed a booking. Refund it instead."). A
 * pending booking QR sale is: that is how staff cancel a QR nobody paid.
 *
 * `canVoidAny` is false for staff, who may void only that pending booking QR
 * sale (staffMayVoid in apps/workers/booking/src/lib/sale-void.ts); every
 * other void is the owner's.
 */
export function canVoidSale(
  status: string,
  tender: string,
  bookingId?: string | null,
  canVoidAny = true,
): boolean {
  if (!canVoidAny) return status === "pending" && tender === "stripe" && Boolean(bookingId);
  if (status === "pending") return true;
  if (bookingId) return false;
  return status === "completed" && tender !== "stripe";
}
