import { calculateCommissionPence } from "./index";

/**
 * Split a sale-level discount pro-rata across the service and retail portions,
 * then apply each portion's commission rate (user decision 2026-07-11: retail
 * has its own rate). Tips are never part of the base. All rounding goes
 * through calculateCommissionPence (WS-4 single rounding path).
 *
 * Shared by the booking worker (which records the sale) and the website's
 * till (which shows a booking's service fee), so the two cannot disagree.
 */
export function computeCommission(args: {
  servicesPence: number;
  retailPence: number;
  discountPence: number;
  commissionRate: number;
  retailCommissionRate: number;
}): { discountedServicesPence: number; discountedRetailPence: number; commissionPence: number } {
  const subtotal = args.servicesPence + args.retailPence;
  const discount = Math.min(Math.max(0, args.discountPence), subtotal);
  const discountedServicesPence =
    subtotal > 0 ? args.servicesPence - Math.round((discount * args.servicesPence) / subtotal) : 0;
  const discountedRetailPence = subtotal - discount - discountedServicesPence;
  const commissionPence =
    calculateCommissionPence(discountedServicesPence, args.commissionRate).commission_pence +
    calculateCommissionPence(discountedRetailPence, args.retailCommissionRate).commission_pence;
  return { discountedServicesPence, discountedRetailPence, commissionPence };
}
