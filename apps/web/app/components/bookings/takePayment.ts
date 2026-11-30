import { formatPence } from "@repo/utils";

/** The statuses the server takes payment for: the till refuses any other. */
const PAYABLE_STATUSES = ["confirmed", "in_progress"];

export function canTakePayment(status: string): boolean {
  return PAYABLE_STATUSES.includes(status);
}

/** Said wherever a booking can be marked as completed. */
export const NO_PAYMENT_NOTE =
  "This only changes the booking's status. No payment is recorded. To record what the customer pays today, use Take payment.";

/** Added for a booking with a creditable deposit. */
export function depositNotRecordedNote(depositPence: number): string {
  return `The ${formatPence(depositPence)} deposit is already paid. The balance will not be recorded.`;
}
