/**
 * A dispute must never be lost, whatever order Stripe's messages arrive in.
 *
 * Stripe can deliver charge.dispute.created BEFORE payment_intent.succeeded
 * (its test dispute card does, by about two seconds). A Checkout payment's
 * rows only learn their PaymentIntent id when "succeeded" is processed, so
 * the dispute used to match nothing, was acknowledged, and the late
 * "succeeded" then recorded an ordinary paid sale. Now the dispute asks
 * Stripe which sale or booking the payment belongs to, a dispute that cannot
 * be placed is refused so Stripe sends it again, and a later "succeeded"
 * never turns a disputed payment back into a paid one.
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dispatch } from "./request";
import { seedService, seedShop, seedStaff, tokenFor } from "./helpers";

const SECRET = "whsec_test";
const encoder = new TextEncoder();

async function postEvent(event: Record<string, unknown>): Promise<Response> {
  const payload = JSON.stringify(event);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", encoder.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${t}.${payload}`));
  const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  return dispatch("POST", "/webhooks/stripe", {
    headers: { "Stripe-Signature": `t=${t},v1=${hex}`, "Content-Type": "application/json" },
    body: event,
  });
}

const evtId = () => `evt_dord_${crypto.randomUUID().slice(0, 12)}`;
const STRIPE_URLS = { success_url: "https://shop.test/done", cancel_url: "https://shop.test/cancel" };

interface Till {
  shop: string;
  staff: string;
  service: string;
  token: string;
}

async function setup(): Promise<Till> {
  const shop = await seedShop("Dispute Order Shop");
  await env.DB.prepare(
    "UPDATE shops SET stripe_connect_account_id = 'acct_dord1', commission_rate = 0.10, retail_commission_rate = 0.20 WHERE id = ?"
  )
    .bind(shop)
    .run();
  const staff = await seedStaff(shop);
  const service = await seedService(shop);
  return { shop, staff, service, token: await tokenFor("admin", shop) };
}

/** A card sale rung at the till and not yet paid: its rows hold no PI id. */
async function ringStripe(t: Till): Promise<string> {
  const res = await dispatch("POST", `/booking/shops/${t.shop}/sales`, {
    headers: { Authorization: `Bearer ${t.token}` },
    body: {
      tender: "stripe",
      ...STRIPE_URLS,
      items: [{ type: "service", serviceId: t.service, quantity: 1, staffId: t.staff }],
    },
  });
  expect(res.status).toBe(200);
  return ((await res.json()) as { sale: { id: string } }).sale.id;
}

/** A booking waiting for its deposit: the deposit row holds the session id. */
async function pendingDepositBooking(t: Till): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
       booking_date, start_time, end_time, status, amount_pence)
     VALUES (?, ?, ?, ?, 'Dora Dispute', 'dora.dispute@test.local', '2099-11-20', '10:00', '10:30', 'pending', 2500)`
  )
    .bind(id, t.shop, t.staff, t.service)
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence, updated_at)
     VALUES (?, ?, 'online', 1250, datetime('now'))`
  )
    .bind(id, t.shop)
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
     VALUES (?, ?, ?, 'deposit', 1250, 'pending', ?)`
  )
    .bind(crypto.randomUUID(), id, t.shop, `cs_dord_${id.slice(0, 8)}`)
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_commission_ledger (id, shop_id, booking_id, services_amount_pence, commission_amount_pence, commission_bearer, status)
     VALUES (?, ?, ?, 2500, 250, 'shop', 'pending')`
  )
    .bind(crypto.randomUUID(), t.shop, id)
    .run();
  return id;
}

function disputed(piId: string, id = evtId()) {
  return postEvent({
    id,
    type: "charge.dispute.created",
    data: { object: { id: `dp_${piId.slice(3)}`, charge: `ch_${piId.slice(3)}`, payment_intent: piId } },
  });
}

function paid(piId: string, metadata: Record<string, string>, id = evtId()) {
  return postEvent({ id, type: "payment_intent.succeeded", data: { object: { id: piId, metadata } } });
}

async function saleStatus(id: string) {
  const row = await env.DB.prepare("SELECT status FROM sales WHERE id = ?").bind(id).first<{ status: string }>();
  return row?.status;
}

async function moneyTxs(where: "sale_id" | "booking_id", id: string) {
  const rows = await env.DB.prepare(
    `SELECT status, stripe_id FROM bw_transactions WHERE ${where} = ? AND type != 'refund'`
  )
    .bind(id)
    .all<{ status: string; stripe_id: string | null }>();
  return rows.results ?? [];
}

async function ledgerStatuses(where: "sale_id" | "booking_id", id: string) {
  const rows = await env.DB.prepare(`SELECT status FROM bw_commission_ledger WHERE ${where} = ?`)
    .bind(id)
    .all<{ status: string }>();
  return (rows.results ?? []).map((r) => r.status);
}

async function dedupeRow(id: string): Promise<unknown> {
  return env.DB.prepare("SELECT id FROM processed_stripe_events WHERE id = ?").bind(id).first();
}

/**
 * Stand in for Stripe's "retrieve a PaymentIntent". `answer` gets the PI id
 * and replies as Stripe would; every lookup is recorded.
 */
function stripeKnows(answer: (piId: string) => Response) {
  const lookups: string[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const m = url.match(/^https:\/\/api\.stripe\.com\/v1\/payment_intents\/([^/?]+)$/);
    if (m && (init?.method ?? "GET") === "GET") {
      const piId = decodeURIComponent(m[1]!);
      lookups.push(piId);
      return answer(piId);
    }
    return real(input, init);
  });
  return lookups;
}

const pi = (id: string, metadata: Record<string, string>) => Response.json({ id, metadata });

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a dispute that arrives before the payment message", () => {
  it("marks the till sale disputed by asking Stripe which sale the payment is for", async () => {
    const t = await setup();
    const saleId = await ringStripe(t);
    const piId = `pi_dord_${saleId.slice(0, 8)}`;
    const lookups = stripeKnows((id) => pi(id, { saleId, shopId: t.shop, type: "sale" }));

    expect((await disputed(piId)).status).toBe(200);

    expect(lookups).toEqual([piId]);
    expect(await saleStatus(saleId)).toBe("disputed");
    expect(await moneyTxs("sale_id", saleId)).toEqual([{ status: "disputed", stripe_id: piId }]);
    expect(await ledgerStatuses("sale_id", saleId)).toEqual(["disputed"]);
  });

  it("keeps the till sale disputed when the payment message follows", async () => {
    const t = await setup();
    const saleId = await ringStripe(t);
    const piId = `pi_dord_${saleId.slice(0, 8)}`;
    stripeKnows((id) => pi(id, { saleId, shopId: t.shop, type: "sale" }));
    expect((await disputed(piId)).status).toBe(200);

    expect((await paid(piId, { saleId, shopId: t.shop, type: "sale" })).status).toBe(200);

    expect(await saleStatus(saleId)).toBe("disputed");
    expect(await moneyTxs("sale_id", saleId)).toEqual([{ status: "disputed", stripe_id: piId }]);
    expect(await ledgerStatuses("sale_id", saleId)).toEqual(["disputed"]);
  });

  it("marks a booking deposit disputed, and the payment message does not undo it", async () => {
    const t = await setup();
    const bookingId = await pendingDepositBooking(t);
    const piId = `pi_dordb_${bookingId.slice(0, 8)}`;
    const metadata = { bookingId, shopId: t.shop, type: "booking_deposit" };
    stripeKnows((id) => pi(id, metadata));

    expect((await disputed(piId)).status).toBe(200);
    expect(await moneyTxs("booking_id", bookingId)).toEqual([{ status: "disputed", stripe_id: piId }]);
    expect(await ledgerStatuses("booking_id", bookingId)).toEqual(["disputed"]);

    expect((await paid(piId, metadata)).status).toBe(200);
    expect(await moneyTxs("booking_id", bookingId)).toEqual([{ status: "disputed", stripe_id: piId }]);
    expect(await ledgerStatuses("booking_id", bookingId)).toEqual(["disputed"]);
  });
});

describe("a payment message that arrives after the dispute was recorded", () => {
  it("does not turn a disputed, already paid sale back into a paid one", async () => {
    const t = await setup();
    const saleId = await ringStripe(t);
    const piId = `pi_dordr_${saleId.slice(0, 8)}`;
    const metadata = { saleId, shopId: t.shop, type: "sale" };
    expect((await paid(piId, metadata)).status).toBe(200);
    expect(await saleStatus(saleId)).toBe("completed");
    const lookups = stripeKnows((id) => pi(id, metadata));
    expect((await disputed(piId)).status).toBe(200);
    // The payment's rows already hold the PI id, so Stripe is not asked.
    expect(lookups).toEqual([]);

    // A second delivery of the same fact under a new event id.
    expect((await paid(piId, metadata)).status).toBe(200);

    expect(await saleStatus(saleId)).toBe("disputed");
    expect(await moneyTxs("sale_id", saleId)).toEqual([{ status: "disputed", stripe_id: piId }]);
    expect(await ledgerStatuses("sale_id", saleId)).toEqual(["disputed"]);
  });
});

describe("a dispute that cannot be placed", () => {
  it("is refused when Stripe cannot be asked, so Stripe sends it again", async () => {
    const t = await setup();
    const saleId = await ringStripe(t);
    const piId = `pi_dordx_${saleId.slice(0, 8)}`;
    let up = false;
    stripeKnows((id) =>
      up
        ? pi(id, { saleId, shopId: t.shop, type: "sale" })
        : Response.json({ error: { message: "stripe down" } }, { status: 500 })
    );
    const id = evtId();

    expect((await disputed(piId, id)).status).toBe(500);
    expect(await dedupeRow(id)).toBeNull();
    expect(await saleStatus(saleId)).toBe("pending");

    up = true;
    expect((await disputed(piId, id)).status).toBe(200);
    expect(await saleStatus(saleId)).toBe("disputed");
  });

  it("is refused when the payment names a sale the records do not hold", async () => {
    const t = await setup();
    const piId = `pi_dordg_${crypto.randomUUID().slice(0, 8)}`;
    stripeKnows((id) => pi(id, { saleId: crypto.randomUUID(), shopId: t.shop, type: "sale" }));
    const id = evtId();

    expect((await disputed(piId, id)).status).toBe(500);
    expect(await dedupeRow(id)).toBeNull();
  });

  it("is acknowledged and logged when the payment belongs to neither a sale nor a booking", async () => {
    const piId = `pi_dordn_${crypto.randomUUID().slice(0, 8)}`;
    stripeKnows((id) => pi(id, {}));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await disputed(piId)).status).toBe(200);

    const scopes = logged.mock.calls.map((c) => (JSON.parse(String(c[0])) as { scope?: string }).scope);
    expect(scopes).toContain("webhook.stripe_dispute_unplaced");
  });
});
