import { NO_PAYMENT_NOTE, depositNotRecordedNote } from "~/components/bookings/takePayment";

/** The body of the "Mark this booking as completed?" dialog. */
export function MarkCompletedNotes({
  customerName,
  depositPence,
}: {
  customerName: string;
  /** A deposit that is paid and still creditable, or null. */
  depositPence: number | null;
}) {
  return (
    <>
      <p>
        {NO_PAYMENT_NOTE}
        {depositPence !== null && ` ${depositNotRecordedNote(depositPence)}`}
      </p>
      <p>
        {customerName} is emailed a request to leave a review, unless you have switched review requests off in
        Settings.
      </p>
      <p>You can change the status again afterwards, but an email that has been sent cannot be taken back.</p>
    </>
  );
}
