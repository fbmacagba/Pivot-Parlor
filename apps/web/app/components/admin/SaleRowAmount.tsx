import { formatPence } from "@repo/utils";

/**
 * A sales-list row's amount: the money taken at the till, with a note for the
 * deposit a booking sale had already been credited. A sale without a deposit
 * shows its whole total, as before.
 */
/** The amount a refund link names: what the row shows, i.e. the money taken at the till. */
export function refundLinkLabel(
  prefix: string,
  sale: { total_pence: number; deposit_credit_pence?: number },
  time: string
): string {
  return `${prefix} ${formatPence(sale.total_pence - (sale.deposit_credit_pence ?? 0))} sale at ${time}`;
}

export function SaleRowAmount({ total_pence, deposit_credit_pence }: { total_pence: number; deposit_credit_pence?: number }) {
  const credit = deposit_credit_pence ?? 0;
  return (
    <span className="w-20 text-right text-sm font-semibold text-gold">
      {formatPence(total_pence - credit)}
      {credit > 0 && <span className="block text-xs font-normal text-white/60">plus {formatPence(credit)} deposit</span>}
    </span>
  );
}
