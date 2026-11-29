/**
 * The one place this worker behaves differently for the end-to-end suite.
 *
 * The suite cannot pay a real card deposit, so on staging the API worker can
 * write a booking whose deposit reads as paid, under a made-up payment
 * reference starting `pi_e2e_` (its routes/e2e-fixtures.ts). Stripe has never
 * heard of that reference, so refunding it for real would always fail. When,
 * and only when, E2E_FIXTURES is "true", a refund of such a reference is
 * treated as done without calling Stripe.
 *
 * E2E_FIXTURES is set in the staging config only. Production never sets it,
 * so there every refund goes to Stripe whatever the reference looks like
 * (test/e2e-deposit.test.ts holds both halves, and reads the config).
 */
import type { Env } from "../types.js";

export const E2E_DEPOSIT_PREFIX = "pi_e2e_";

/** True only for a made-up test deposit, and only where fixtures are on. */
export function isE2eDeposit(env: Pick<Env, "E2E_FIXTURES">, paymentIntentId: string): boolean {
  return env.E2E_FIXTURES === "true" && paymentIntentId.startsWith(E2E_DEPOSIT_PREFIX);
}
