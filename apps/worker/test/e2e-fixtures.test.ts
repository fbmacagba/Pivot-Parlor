// The end-to-end suite's "paid deposit" fixture. It writes a booking whose
// deposit reads as paid without any payment, so it must be impossible to
// reach in production: E2E_FIXTURES unset (as there) answers 404 and writes
// nothing, whoever asks.
import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import wranglerToml from "../wrangler.toml?raw";
import { authHeaders, seedShop, seedStaff } from "./helpers";
import { adminToken, devToken } from "./audit-helpers";

async function e2eShop(slugPrefix = "e2e-") {
  const shopId = await seedShop("E2E Fixture Shop");
  await env.DB.prepare("UPDATE shops SET slug = ? WHERE id = ?").bind(`${slugPrefix}${crypto.randomUUID()}`, shopId).run();
  const staffId = await seedStaff(shopId);
  const serviceId = crypto.randomUUID();
  await env.DB
    .prepare("INSERT INTO services (id, shop_id, name, duration_min, price_pence, category, is_active) VALUES (?, ?, 'Fixture cut', 30, 2400, NULL, 1)")
    .bind(serviceId, shopId)
    .run();
  return { shopId, staffId, serviceId };
}

async function post(
  shopId: string,
  token: string,
  body: Record<string, unknown>,
  opts: { fixtures: boolean; header?: boolean },
) {
  const request = new Request(`https://worker.test/api/shops/${shopId}/e2e/paid-deposit-booking`, {
    method: "POST",
    headers: {
      ...authHeaders(token),
      "Content-Type": "application/json",
      ...(opts.header === false ? {} : { "X-E2E-Test-Mock": "1" }),
    },
    body: JSON.stringify(body),
  });
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    request as never,
    (opts.fixtures ? { ...env, E2E_FIXTURES: "true" } : env) as never,
    ctx as never,
  );
  await waitOnExecutionContext(ctx);
  return res as unknown as Response;
}

const bookingCount = async (shopId: string) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM bookings WHERE shop_id = ?").bind(shopId).first<{ n: number }>())!.n;

describe("the paid-deposit test fixture", () => {
  it("does not exist when fixtures are off, as in production, even for a developer", async () => {
    expect((env as { E2E_FIXTURES?: string }).E2E_FIXTURES).toBeUndefined();
    const { shopId, staffId, serviceId } = await e2eShop();
    const { token } = await devToken();
    const res = await post(shopId, token, { staff_id: staffId, service_id: serviceId }, { fixtures: false });
    expect(res.status).toBe(404);
    expect(await bookingCount(shopId)).toBe(0);
  });

  it("writes a booking with a paid deposit for a developer on an e2e- shop", async () => {
    const { shopId, staffId, serviceId } = await e2eShop();
    const { token } = await devToken();
    const res = await post(shopId, token, { staff_id: staffId, service_id: serviceId, slot: 2 }, { fixtures: true });
    expect(res.status, await res.clone().text()).toBe(201);
    const { data } = (await res.json()) as { data: { booking_id: string; deposit_pence: number } };
    expect(data.deposit_pence).toBe(1200);

    const state = await env.DB
      .prepare("SELECT deposit_amount_pence, deposit_paid_at, stripe_payment_intent_id FROM bw_booking_state WHERE booking_id = ?")
      .bind(data.booking_id)
      .first<{ deposit_amount_pence: number; deposit_paid_at: string; stripe_payment_intent_id: string }>();
    expect(state?.deposit_amount_pence).toBe(1200);
    expect(state?.deposit_paid_at).toBeTruthy();
    expect(state?.stripe_payment_intent_id).toMatch(/^pi_e2e_[0-9a-f]{32}$/);
    const tx = await env.DB
      .prepare("SELECT status, amount_pence, stripe_id FROM bw_transactions WHERE booking_id = ? AND type = 'deposit'")
      .bind(data.booking_id)
      .first<{ status: string; amount_pence: number; stripe_id: string }>();
    expect(tx).toEqual({ status: "captured", amount_pence: 1200, stripe_id: state!.stripe_payment_intent_id });
    const booking = await env.DB
      .prepare("SELECT status, staff_id, start_time FROM bookings WHERE id = ?")
      .bind(data.booking_id)
      .first<{ status: string; staff_id: string; start_time: string }>();
    expect(booking).toMatchObject({ status: "confirmed", staff_id: staffId });
    expect(new Date(booking!.start_time).getTime()).toBeGreaterThan(Date.now());
  });

  it("refuses without the test header, for a shop owner, and for a shop that is not an e2e- shop", async () => {
    const e2e = await e2eShop();
    const { token: dev } = await devToken();
    const body = { staff_id: e2e.staffId, service_id: e2e.serviceId };

    expect((await post(e2e.shopId, dev, body, { fixtures: true, header: false })).status).toBe(404);
    const { token: owner } = await adminToken(e2e.shopId);
    expect((await post(e2e.shopId, owner, body, { fixtures: true })).status).toBe(403);
    expect(await bookingCount(e2e.shopId)).toBe(0);

    const real = await e2eShop("real-");
    const res = await post(real.shopId, dev, { staff_id: real.staffId, service_id: real.serviceId }, { fixtures: true });
    expect(res.status).toBe(404);
    expect(await bookingCount(real.shopId)).toBe(0);
  });

  it("refuses staff or a service from another shop", async () => {
    const mine = await e2eShop();
    const other = await e2eShop();
    const { token } = await devToken();
    const res = await post(mine.shopId, token, { staff_id: other.staffId, service_id: mine.serviceId }, { fixtures: true });
    expect(res.status).toBe(400);
    expect(await bookingCount(mine.shopId)).toBe(0);
  });

  it("fixtures are switched on in the staging config only, never production", () => {
    const text = (wranglerToml as string).replace(/^\s*#.*$/gm, "");
    const at = text.indexOf("[env.staging]");
    expect(at).toBeGreaterThan(0);
    expect(text.slice(0, at)).not.toContain("E2E_FIXTURES");
    expect(text.slice(at)).toMatch(/^E2E_FIXTURES = "true"$/m);
  });
});
