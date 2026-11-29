// The end-to-end suite's made-up deposit (a payment reference starting
// pi_e2e_) is refunded without calling Stripe on staging, where E2E_FIXTURES
// is "true". Everywhere else, production included, the same reference goes to
// Stripe like any other. The test Stripe (vitest.config.ts) answers a refund
// with an id starting re_idem_, so that prefix on the stored refund proves
// Stripe was called, and re_e2e_ proves it was not.
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { isE2eDeposit } from "../src/lib/e2e";
import { depositRequest, refundRequestRow, seedService, seedShop, seedStaff, tokenFor } from "./helpers";

async function seedPaidDeposit(shop: string, paymentRef: string): Promise<string> {
  const staff = await seedStaff(shop);
  const service = await seedService(shop, 30);
  const bookingId = crypto.randomUUID();
  await env.DB.batch([
    env.DB
      .prepare(
        `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
           booking_date, start_time, end_time, status, amount_pence)
         VALUES (?, ?, ?, ?, 'E2E Deposit Customer', 'e2e-deposit@example.com',
           '2099-09-20', '2099-09-20T10:00:00.000Z', '2099-09-20T10:30:00.000Z', 'confirmed', 2500)`
      )
      .bind(bookingId, shop, staff, service),
    env.DB
      .prepare(
        `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence,
           deposit_application_fee_pence, deposit_paid_at, stripe_payment_intent_id, updated_at)
         VALUES (?, ?, 'online', 1250, 0, datetime('now'), ?, datetime('now'))`
      )
      .bind(bookingId, shop, paymentRef),
    env.DB
      .prepare(
        `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
         VALUES (?, ?, ?, 'deposit', 1250, 'captured', ?)`
      )
      .bind(crypto.randomUUID(), bookingId, shop, paymentRef),
  ]);
  return bookingId;
}

/** Approve a deposit refund, with fixtures on (staging) or unset (production). */
async function approveRefund(shop: string, bookingId: string, fixtures: boolean) {
  const requestId = await depositRequest(shop, bookingId);
  const request = new Request(`https://booking.test/booking/shops/${shop}/bookings/${bookingId}/cancel`, {
    method: "POST",
    headers: { Authorization: `Bearer ${await tokenFor("admin", shop)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ refundDeposit: true, refund_request_id: requestId }),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    request as never,
    (fixtures ? { ...env, E2E_FIXTURES: "true" } : env) as never,
    ctx as never
  );
  await waitOnExecutionContext(ctx);
  return { res: res as unknown as Response, requestId };
}

function tx(bookingId: string, type: "deposit" | "refund") {
  return env.DB
    .prepare("SELECT status, stripe_id, amount_pence FROM bw_transactions WHERE booking_id = ? AND type = ?")
    .bind(bookingId, type)
    .first<{ status: string; stripe_id: string; amount_pence: number }>();
}

describe("the end-to-end suite's made-up deposit", () => {
  it("the test environment has fixtures off, like production", () => {
    expect((env as { E2E_FIXTURES?: string }).E2E_FIXTURES).toBeUndefined();
  });

  it("is refunded through Stripe when fixtures are off, as in production", async () => {
    const shop = await seedShop("E2E Off Shop");
    const bookingId = await seedPaidDeposit(shop, "pi_e2e_off1");
    const { res } = await approveRefund(shop, bookingId, false);
    expect(res.status).toBe(200);
    expect((await tx(bookingId, "refund"))?.stripe_id).toBe(`re_idem_deposit-refund:${bookingId}`);
    // Only Stripe's charge.refunded webhook marks the deposit refunded.
    expect((await tx(bookingId, "deposit"))?.status).toBe("captured");
  });

  it("is refunded without Stripe when fixtures are on, and reads as refunded", async () => {
    const shop = await seedShop("E2E On Shop");
    const bookingId = await seedPaidDeposit(shop, "pi_e2e_on1");
    const { res, requestId } = await approveRefund(shop, bookingId, true);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: { deposit_action: string; refund_pence: number } }).data).toMatchObject({
      deposit_action: "refunded",
      refund_pence: 1250,
    });
    const refund = await tx(bookingId, "refund");
    expect(refund?.stripe_id).toMatch(/^re_e2e_[0-9a-f]{32}$/);
    expect(refund).toMatchObject({ status: "completed", amount_pence: 1250 });
    expect((await tx(bookingId, "deposit"))?.status).toBe("refunded");
    expect((await refundRequestRow(requestId))?.status).toBe("approved");
    const booking = await env.DB.prepare("SELECT status FROM bookings WHERE id = ?").bind(bookingId).first<{ status: string }>();
    expect(booking?.status).toBe("cancelled");
  });

  it("a real deposit still goes to Stripe when fixtures are on", async () => {
    const shop = await seedShop("E2E Real Shop");
    const bookingId = await seedPaidDeposit(shop, "pi_3RealLookingReference");
    const { res } = await approveRefund(shop, bookingId, true);
    expect(res.status).toBe(200);
    expect((await tx(bookingId, "refund"))?.stripe_id).toBe(`re_idem_deposit-refund:${bookingId}`);
  });

  it("needs both the setting and the made-up reference", () => {
    expect(isE2eDeposit({ E2E_FIXTURES: "true" }, "pi_e2e_abc")).toBe(true);
    expect(isE2eDeposit({ E2E_FIXTURES: "true" }, "pi_abc")).toBe(false);
    expect(isE2eDeposit({ E2E_FIXTURES: "true" }, "x_pi_e2e_abc")).toBe(false);
    expect(isE2eDeposit({}, "pi_e2e_abc")).toBe(false);
    expect(isE2eDeposit({ E2E_FIXTURES: "false" }, "pi_e2e_abc")).toBe(false);
    expect(isE2eDeposit({ E2E_FIXTURES: "TRUE" }, "pi_e2e_abc")).toBe(false);
  });

  it("is switched on in the staging config only, never production", () => {
    const text = (wranglerToml as string).replace(/^\s*#.*$/gm, "");
    const at = text.indexOf("[env.staging]");
    expect(at).toBeGreaterThan(0);
    expect(text.slice(0, at)).not.toContain("E2E_FIXTURES");
    expect(text.slice(at)).toMatch(/^E2E_FIXTURES = "true"$/m);
    // No other environment exists that could carry it.
    expect([...text.matchAll(/^\[env\.([a-z]+)\]/gm)].map((m) => m[1])).toEqual(["staging"]);
  });
});
