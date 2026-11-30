/**
 * Taking a booking's balance by Stripe QR at the till. The sale waits
 * (pending) and the booking stays open until the payment lands. The QR page
 * charges the balance (the total less the deposit already paid), and its
 * application fee is the commission the deposit did not already collect.
 *
 * When the payment lands on a booking that is still open, the sale settles
 * and the booking completes together. When it lands on a booking that was
 * cancelled, completed by hand or swept to no_show meanwhile, or whose deposit
 * went back, the sale is voided, its stock put back and the payment refunded
 * in full; the booking and its deposit stay exactly as the other action left
 * them. One booking never holds two live sales.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateCommissionPence } from "@repo/utils";
import worker from "../src/index";
import { ALREADY_PAID_MESSAGE } from "../src/lib/booking-sale";
import { seedProduct, seedService, seedShop, seedStaff, tokenFor } from "./helpers";

const SECRET = "whsec_test";
const encoder = new TextEncoder();
const STRIPE_URLS = { success_url: "https://shop.test/done", cancel_url: "https://shop.test/cancel" };
const evtId = () => `evt_bss_${crypto.randomUUID().slice(0, 12)}`;
const piFor = (saleId: string) => `pi_bss_${saleId.slice(0, 8)}`;
const COMMISSION_ON_2500 = calculateCommissionPence(2500, 0.1).commission_pence;

interface Till {
  shop: string;
  staff: string;
  service: string;
  token: string;
}

/** A Connect-enabled shop: commission 10%, retail commission 20%. */
async function setup(name = "QR Balance Barbers"): Promise<Till> {
  const shop = await seedShop(name);
  await env.DB.prepare(
    "UPDATE shops SET stripe_connect_account_id = 'acct_bss1', commission_rate = 0.10, retail_commission_rate = 0.20 WHERE id = ?"
  )
    .bind(shop)
    .run();
  const staff = await seedStaff(shop);
  return { shop, staff, service: await seedService(shop), token: await tokenFor("admin", shop) };
}

let slot = 0;

/** A 2500p booking with a captured deposit (1250p unless told otherwise),
 *  whose payment carried a 10% application fee; `deposit: null` means none. */
async function booking(t: Till, o: { status?: string; deposit?: number | null; txStatus?: string } = {}): Promise<string> {
  const id = crypto.randomUUID();
  const hour = String(9 + (slot++ % 10)).padStart(2, "0");
  await env.DB.prepare(
    `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
       booking_date, start_time, end_time, status, amount_pence)
     VALUES (?, ?, ?, ?, 'Sam Carter', 'sam@test.local', '2099-12-02', ?, ?, ?, 2500)`
  )
    .bind(id, t.shop, t.staff, t.service, `${hour}:00`, `${hour}:30`, o.status ?? "confirmed")
    .run();
  const deposit = o.deposit === undefined ? 1250 : o.deposit;
  if (deposit === null) return id;
  await env.DB.prepare(
    `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence,
       deposit_application_fee_pence, deposit_paid_at, updated_at)
     VALUES (?, ?, 'online', ?, ?, datetime('now'), datetime('now'))`
  )
    .bind(id, t.shop, deposit, calculateCommissionPence(deposit, 0.1).commission_pence)
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
     VALUES (?, ?, ?, 'deposit', ?, ?, ?)`
  )
    .bind(crypto.randomUUID(), id, t.shop, deposit, o.txStatus ?? "captured", `pi_dep_${id.slice(0, 8)}`)
    .run();
  return id;
}

async function send(request: Request, e: unknown = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as never, e as never, ctx as never);
  await waitOnExecutionContext(ctx);
  return res as unknown as Response;
}

interface SaleJson {
  success: boolean;
  error?: string;
  sale: {
    id: string;
    status: string;
    booking_id: string | null;
    total_pence: number;
    deposit_credit_pence: number;
    due_now_pence: number;
    tender_type: string;
    payment_url: string | null;
  };
}

/** Take payment on `bookingId`: Stripe QR unless the body says otherwise. */
function take(t: Till, bookingId: string, body: Record<string, unknown> = {}, e: unknown = env): Promise<Response> {
  return send(
    new Request(`https://booking.test/booking/shops/${t.shop}/sales`, {
      method: "POST",
      headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tender: "stripe", ...STRIPE_URLS, booking_id: bookingId, ...body }),
    }),
    e
  );
}

async function takeQr(t: Till, bookingId: string, body: Record<string, unknown> = {}): Promise<SaleJson["sale"]> {
  const res = await take(t, bookingId, body);
  const json = (await res.json()) as SaleJson;
  expect(res.status, json.error).toBe(200);
  return json.sale;
}

async function postEvent(event: Record<string, unknown>, e: unknown = env): Promise<Response> {
  const payload = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey("raw", encoder.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(`${ts}.${payload}`));
  const hex = Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
  return send(
    new Request("https://booking.test/webhooks/stripe", {
      method: "POST",
      headers: { "Stripe-Signature": `t=${ts},v1=${hex}`, "Content-Type": "application/json" },
      body: payload,
    }),
    e
  );
}

/** payment_intent.succeeded for the QR sale, with the metadata the till sets. */
function paid(t: Till, saleId: string, bookingId: string, id = evtId(), e: unknown = env): Promise<Response> {
  return postEvent(
    {
      id,
      type: "payment_intent.succeeded",
      data: { object: { id: piFor(saleId), metadata: { saleId, shopId: t.shop, type: "sale", bookingId } } },
    },
    e
  );
}

async function saleRow(id: string) {
  return env.DB.prepare("SELECT status, refunded_pence, stripe_payment_intent_id FROM sales WHERE id = ?")
    .bind(id)
    .first<{ status: string; refunded_pence: number; stripe_payment_intent_id: string | null }>();
}

async function sessionOf(saleId: string): Promise<string> {
  const row = await env.DB.prepare("SELECT stripe_checkout_session_id AS s FROM sales WHERE id = ?")
    .bind(saleId)
    .first<{ s: string | null }>();
  expect(row?.s, "the sale has no Checkout Session").toMatch(/.+/);
  return row!.s!;
}

async function bookingRow(id: string) {
  return env.DB.prepare("SELECT status, amount_pence, commission_pence FROM bookings WHERE id = ?")
    .bind(id)
    .first<{ status: string; amount_pence: number; commission_pence: number }>();
}

async function stateRow(id: string) {
  return env.DB.prepare("SELECT completed_at, total_amount_pence FROM bw_booking_state WHERE booking_id = ?")
    .bind(id)
    .first<{ completed_at: string | null; total_amount_pence: number | null }>();
}

async function depositTx(bookingId: string) {
  return env.DB.prepare("SELECT sale_id, status FROM bw_transactions WHERE booking_id = ? AND type = 'deposit'")
    .bind(bookingId)
    .first<{ sale_id: string | null; status: string }>();
}

/** The booking, its state row and its booking-only money rows, whole. */
async function bookingSnapshot(id: string) {
  const booking = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first();
  const state = await env.DB.prepare("SELECT * FROM bw_booking_state WHERE booking_id = ?").bind(id).first();
  const money = await env.DB.prepare("SELECT * FROM bw_transactions WHERE booking_id = ? ORDER BY id").bind(id).all();
  const ledger = await env.DB.prepare(
    "SELECT * FROM bw_commission_ledger WHERE booking_id = ? AND sale_id IS NULL ORDER BY id"
  )
    .bind(id)
    .all();
  return { booking, state, money: money.results, ledger: ledger.results };
}

/** The sale with its lines' money rows and ledger, whole. */
async function saleSnapshot(saleId: string) {
  const sale = await env.DB.prepare("SELECT * FROM sales WHERE id = ?").bind(saleId).first();
  const money = await env.DB.prepare("SELECT * FROM bw_transactions WHERE sale_id = ? ORDER BY id").bind(saleId).all();
  const ledger = await env.DB.prepare("SELECT * FROM bw_commission_ledger WHERE sale_id = ? ORDER BY id")
    .bind(saleId)
    .all();
  return { sale, money: money.results, ledger: ledger.results };
}

async function saleTxs(saleId: string) {
  const { results } = await env.DB.prepare(
    "SELECT type, amount_pence, status, stripe_id FROM bw_transactions WHERE sale_id = ? ORDER BY type DESC"
  )
    .bind(saleId)
    .all<{ type: string; amount_pence: number; status: string; stripe_id: string | null }>();
  return results;
}

async function refundTxs(saleId: string) {
  const { results } = await env.DB.prepare(
    "SELECT amount_pence, status, stripe_id FROM bw_transactions WHERE sale_id = ? AND type = 'refund'"
  )
    .bind(saleId)
    .all<{ amount_pence: number; status: string; stripe_id: string | null }>();
  return results;
}

async function ledgerStatuses(saleId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT status FROM bw_commission_ledger WHERE sale_id = ?")
    .bind(saleId)
    .all<{ status: string }>();
  return results.map((r) => r.status);
}

async function salesFor(bookingId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE booking_id = ?")
    .bind(bookingId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function liveSalesFor(bookingId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE booking_id = ? AND status != 'voided'")
    .bind(bookingId)
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

async function stockQty(shop: string, product: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT quantity FROM stock_levels WHERE shop_id = ? AND product_id = ? AND variant_id IS NULL"
  )
    .bind(shop, product)
    .first<{ quantity: number }>();
  return Number(row?.quantity ?? 0);
}

async function dedupeRow(eventId: string): Promise<unknown> {
  return env.DB.prepare("SELECT id FROM processed_stripe_events WHERE id = ?").bind(eventId).first();
}

/** The webhook's latest outcome entry for the sale. */
async function webhookOutcome(saleId: string) {
  const row = await env.DB.prepare(
    `SELECT shop_id, entity_type, entity_id, outcome, changes_json, details_json FROM audit_log
      WHERE action = 'payment.stripe.webhook' AND phase = 'outcome' AND entity_id = ?
      ORDER BY occurred_at DESC, rowid DESC LIMIT 1`
  )
    .bind(saleId)
    .first<{
      shop_id: string;
      entity_type: string;
      entity_id: string;
      outcome: string;
      changes_json: string | null;
      details_json: string;
    }>();
  expect(row, "no webhook outcome entry for the sale").not.toBeNull();
  return row!;
}

/** Records Stripe calls ("METHOD /path", the form body and the
 *  Idempotency-Key); `answer` may reply in Stripe's place. */
function spyStripe(answer: (url: string) => Response | null = () => null) {
  const calls: Array<{ call: string; body: string; idem: string | null }> = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.stripe.com/")) {
      calls.push({
        call: `${init?.method ?? "GET"} ${new URL(url).pathname}`,
        body: String(init?.body ?? ""),
        idem: new Headers(init?.headers).get("Idempotency-Key"),
      });
      const forced = answer(url);
      if (forced) return forced;
    }
    return real(input, init);
  });
  return calls;
}

function lastCheckout(calls: Array<{ call: string; body: string }>): URLSearchParams {
  const made = calls.filter((c) => c.call === "POST /v1/checkout/sessions");
  expect(made.length, "no Checkout Session was created").toBeGreaterThan(0);
  return new URLSearchParams(made[made.length - 1]!.body);
}

function refundCalls(calls: Array<{ call: string; body: string }>): URLSearchParams[] {
  return calls.filter((c) => c.call === "POST /v1/refunds").map((c) => new URLSearchParams(c.body));
}

/** env whose DB runs `competitor` just before the sale's batch runs. */
function beforeSaleBatch(competitor: () => Promise<unknown>): unknown {
  const real = env.DB;
  let sawSaleInsert = false;
  let fired = false;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/^\s*INSERT INTO sales /.test(sql)) sawSaleInsert = true;
          return target.prepare(sql);
        };
      }
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (sawSaleInsert && !fired) {
            fired = true;
            await competitor();
          }
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB: db };
}

/** env whose DB runs `competitor` just before the till claims the booking. */
function beforeBookingClaim(competitor: () => Promise<unknown>): unknown {
  const real = env.DB;
  let fired = false;
  const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrapStmt(target.bind(...args));
        if (prop === "run") {
          return async () => {
            if (!fired) {
              fired = true;
              await competitor();
            }
            return target.run();
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = target.prepare(sql);
          return /^\s*UPDATE bookings SET status = 'completed'/.test(sql) ? wrapStmt(stmt) : stmt;
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { ...env, DB: db };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Take payment on a booking by Stripe QR", () => {
  it("Stripe QR leaves the booking open until the payment lands", async () => {
    const t = await setup();
    const id = await booking(t);
    const before = await bookingSnapshot(id);
    const sale = await takeQr(t, id);

    expect(sale).toMatchObject({
      status: "pending",
      booking_id: id,
      total_pence: 2500,
      deposit_credit_pence: 1250,
      due_now_pence: 1250,
      tender_type: "stripe",
    });
    expect(sale.payment_url).toBe(`https://checkout.stripe.com/c/pay/cs_idem_sale:${sale.id}`);
    expect((await saleRow(sale.id))?.status).toBe("pending");
    // Nothing on the booking moves until the money does.
    expect(await bookingSnapshot(id)).toEqual(before);
    expect((await bookingRow(id))?.status).toBe("confirmed");
    expect(await saleTxs(sale.id)).toEqual([
      { type: "sale", amount_pence: 1250, status: "pending", stripe_id: `cs_idem_sale:${sale.id}` },
    ]);
    expect(await ledgerStatuses(sale.id)).toEqual(["pending"]);
  });

  it("the QR charge is the balance, not the total", async () => {
    const t = await setup();
    const id = await booking(t);
    const calls = spyStripe();
    const sale = await takeQr(t, id);

    const form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("1250");
    // The payment names its booking, and the webhook still reads it as a till sale.
    expect(form.get("metadata[type]")).toBe("sale");
    expect(form.get("metadata[saleId]")).toBe(sale.id);
    expect(form.get("metadata[bookingId]")).toBe(id);
    expect(form.get("payment_intent_data[metadata][type]")).toBe("sale");
    expect(form.get("payment_intent_data[metadata][saleId]")).toBe(sale.id);
    expect(form.get("payment_intent_data[metadata][bookingId]")).toBe(id);
  });

  it("the application fee is the commission not yet collected, capped at the charge", async () => {
    const calls = spyStripe();

    // Commission 250 on the 2500 sale; the deposit's payment already took 125.
    const t = await setup();
    await takeQr(t, await booking(t));
    let form = lastCheckout(calls);
    expect(COMMISSION_ON_2500).toBe(250);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("1250");
    expect(form.get("payment_intent_data[application_fee_amount]")).toBe("125");

    // The customer bears the commission: they pay 2750 less the deposit, and
    // the fee is still the uncollected 125, never more than the charge.
    const c = await setup("Customer Bears Barbers");
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(c.shop).run();
    await takeQr(c, await booking(c));
    form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("1500");
    expect(form.get("payment_intent_data[application_fee_amount]")).toBe("125");

    // A 2400 deposit whose payment carried no fee leaves 250 uncollected but
    // only 100 to charge: the fee is capped at the charge.
    const big = await booking(t, { deposit: 2400 });
    await env.DB.prepare("UPDATE bw_booking_state SET deposit_application_fee_pence = 0 WHERE booking_id = ?")
      .bind(big)
      .run();
    await takeQr(t, big);
    form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("100");
    expect(form.get("payment_intent_data[application_fee_amount]")).toBe("100");

    // No deposit: the whole commission, on the whole price.
    await takeQr(t, await booking(t, { deposit: null }));
    form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("2500");
    expect(form.get("payment_intent_data[application_fee_amount]")).toBe("250");
  });

  it("a balance that is only a tip sends no application fee", async () => {
    const t = await setup();
    // The 2500 deposit's payment already carried the whole 250 commission,
    // so the 300 tip left to pay owes the platform nothing.
    const id = await booking(t, { deposit: 2500 });
    const calls = spyStripe();
    const sale = await takeQr(t, id, { tip_pence: 300 });
    expect(sale).toMatchObject({ total_pence: 2800, deposit_credit_pence: 2500, due_now_pence: 300 });

    const form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("300");
    expect(form.has("payment_intent_data[application_fee_amount]")).toBe(false);
    // Still a destination charge on the shop's account.
    expect(form.get("payment_intent_data[transfer_data][destination]")).toBe("acct_bss1");
  });

  it("a counter QR sale still sends its commission as the application fee", async () => {
    const t = await setup();
    const calls = spyStripe();
    const res = await send(
      new Request(`https://booking.test/booking/shops/${t.shop}/sales`, {
        method: "POST",
        headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          tender: "stripe",
          ...STRIPE_URLS,
          items: [{ type: "service", serviceId: t.service, quantity: 1, staffId: t.staff }],
        }),
      })
    );
    expect(res.status).toBe(200);
    const form = lastCheckout(calls);
    expect(form.get("line_items[0][price_data][unit_amount]")).toBe("2500");
    expect(form.get("payment_intent_data[application_fee_amount]")).toBe(String(COMMISSION_ON_2500));
    expect(form.get("payment_intent_data[transfer_data][destination]")).toBe("acct_bss1");
    expect(form.has("metadata[bookingId]")).toBe(false);
  });

  it("the payment landing completes the sale and the booking", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeQr(t, id);
    const calls = spyStripe();

    expect((await paid(t, sale.id, id)).status).toBe(200);

    expect(await saleRow(sale.id)).toEqual({
      status: "completed",
      refunded_pence: 0,
      stripe_payment_intent_id: piFor(sale.id),
    });
    expect(await bookingRow(id)).toEqual({ status: "completed", amount_pence: 2500, commission_pence: COMMISSION_ON_2500 });
    const state = await stateRow(id);
    expect(state?.completed_at).toBeTruthy();
    expect(state?.total_amount_pence).toBe(2500);
    // The deposit stays a booking-only row (spec "What is recorded").
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
    expect(await saleTxs(sale.id)).toEqual([
      { type: "sale", amount_pence: 1250, status: "captured", stripe_id: piFor(sale.id) },
    ]);
    expect(await ledgerStatuses(sale.id)).toEqual(["transferred"]);
    expect(calls).toEqual([]);

    const outcome = await webhookOutcome(sale.id);
    expect(outcome).toMatchObject({ shop_id: t.shop, entity_type: "sale", outcome: "succeeded" });
    expect(JSON.parse(String(outcome.changes_json))).toEqual({ status: ["pending", "completed"] });
    expect(JSON.parse(outcome.details_json)).toMatchObject({ resolved: true, booking_completed: true });
  });

  it("an in-progress booking, or one with no deposit, completes the same way", async () => {
    const t = await setup();
    const started = await booking(t, { status: "in_progress" });
    const noDeposit = await booking(t, { deposit: null });
    // A deposit refunded before Take payment earns no credit, so its state no
    // longer matters when the payment lands.
    const refunded = await booking(t, { txStatus: "refunded" });
    for (const id of [started, noDeposit, refunded]) {
      const sale = await takeQr(t, id);
      expect((await paid(t, sale.id, id)).status, id).toBe(200);
      expect((await saleRow(sale.id))?.status, id).toBe("completed");
      expect((await bookingRow(id))?.status, id).toBe("completed");
      expect((await stateRow(id))?.completed_at, id).toBeTruthy();
    }
  });

  it("the payment landing sends the customer's review request", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeQr(t, id);
    const sent: Array<{ to?: unknown }> = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === "https://api.resend.com/emails") {
        sent.push(JSON.parse(String(init?.body ?? "{}")) as { to?: unknown });
        return Response.json({ id: "sent-in-test" });
      }
      return real(input, init);
    });
    const withKey = { ...env, RESEND_API_KEY: "test-resend-key", QUEUE: undefined };

    expect((await paid(t, sale.id, id, evtId(), withKey)).status).toBe(200);
    expect(sent.map((s) => s.to)).toEqual(["sam@test.local"]);

    // A payment that is refunded because the booking closed asks for no review.
    const closed = await booking(t);
    const late = await takeQr(t, closed);
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(closed).run();
    expect((await paid(t, late.id, closed, evtId(), withKey)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  it("an expired QR page voids the sale and leaves the booking open", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const before = await bookingSnapshot(id);
    const sale = await takeQr(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(await stockQty(t.shop, product)).toBe(4);

    const res = await postEvent({
      id: evtId(),
      type: "checkout.session.expired",
      data: {
        object: { id: await sessionOf(sale.id), metadata: { saleId: sale.id, shopId: t.shop, type: "sale", bookingId: id } },
      },
    });
    expect(res.status).toBe(200);
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await stockQty(t.shop, product)).toBe(5);
    expect(await bookingSnapshot(id)).toEqual(before);

    // Take payment can be pressed again.
    const again = await takeQr(t, id);
    expect(again).toMatchObject({ status: "pending", due_now_pence: 1250 });
  });

  it("a cashier void of the unpaid QR sale leaves the booking open", async () => {
    const t = await setup();
    const id = await booking(t);
    const before = await bookingSnapshot(id);
    const sale = await takeQr(t, id);

    const res = await send(
      new Request(`https://booking.test/booking/shops/${t.shop}/sales/${sale.id}/void`, {
        method: "POST",
        headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
        body: "{}",
      })
    );
    expect(res.status).toBe(200);
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await bookingSnapshot(id)).toEqual(before);
    expect((await takeQr(t, id)).status).toBe("pending");
  });

  it("a Stripe failure creating the QR page leaves the booking open", async () => {
    // The fake Stripe fails a Checkout Session whose form mentions "fail".
    const t = await setup("Shop that will fail");
    const id = await booking(t);
    const before = await bookingSnapshot(id);
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await take(t, id);
    expect(res.status).toBe(502);
    expect(await bookingSnapshot(id)).toEqual(before);
    expect(await liveSalesFor(id)).toBe(0);
  });

  it("two QR sales for one booking cannot both exist", async () => {
    const t = await setup();
    const id = await booking(t);
    await takeQr(t, id);

    const second = await take(t, id);
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ success: false, error: ALREADY_PAID_MESSAGE });
    // Nor a cash one while the QR page is open.
    const cash = await take(t, id, { tender: "cash" });
    expect(cash.status).toBe(409);
    expect(await salesFor(id)).toBe(1);
    expect((await bookingRow(id))?.status).toBe("confirmed");
  });

  it("two QR presses at once: the one that records second is refused", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const cart = { items: [{ type: "product", productId: product, quantity: 1 }] };

    // Both pass the quote; the competitor records its sale first.
    let competitor: Response | null = null;
    const res = await take(
      t,
      id,
      cart,
      beforeSaleBatch(async () => {
        competitor = await take(t, id, cart);
      })
    );
    expect(competitor!.status).toBe(200);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: ALREADY_PAID_MESSAGE });
    expect(await salesFor(id)).toBe(1);
    // The refused press gave its stock back.
    expect(await stockQty(t.shop, product)).toBe(4);
    expect((await bookingRow(id))?.status).toBe("confirmed");
  });

  it("a QR press that loses to a cash payment recorded meanwhile is refused", async () => {
    const t = await setup();
    const id = await booking(t);
    let competitor: Response | null = null;
    const res = await take(
      t,
      id,
      {},
      beforeSaleBatch(async () => {
        competitor = await take(t, id, { tender: "cash" });
      })
    );
    expect(competitor!.status).toBe(200);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: ALREADY_PAID_MESSAGE });
    expect(await salesFor(id)).toBe(1);
    expect((await bookingRow(id))?.status).toBe("completed");
  });

  it("a cash payment that loses to a QR sale recorded meanwhile is refused and puts the booking back", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const before = await bookingSnapshot(id);

    // The QR sale is recorded after the cash press passed its quote and just
    // before it claims the booking (which a QR sale leaves open).
    let competitor: Response | null = null;
    const res = await take(
      t,
      id,
      { tender: "cash", items: [{ type: "product", productId: product, quantity: 1 }] },
      beforeBookingClaim(async () => {
        competitor = await take(t, id);
      })
    );
    expect(competitor!.status).toBe(200);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: ALREADY_PAID_MESSAGE });
    expect(await salesFor(id)).toBe(1);
    expect(await bookingSnapshot(id)).toEqual(before);
    expect(await stockQty(t.shop, product)).toBe(5);
  });
});

describe("a QR payment that lands on a booking no longer open", () => {
  /** Take payment by QR, let `meanwhile` close the booking, then pay. */
  async function lateLanding(
    t: Till,
    id: string,
    meanwhile: () => Promise<unknown>,
    body: Record<string, unknown> = {}
  ): Promise<{ saleId: string; before: Awaited<ReturnType<typeof bookingSnapshot>>; calls: Array<{ call: string; body: string }> }> {
    const sale = await takeQr(t, id, body);
    await meanwhile();
    const before = await bookingSnapshot(id);
    const calls = spyStripe();
    expect((await paid(t, sale.id, id)).status).toBe(200);
    return { saleId: sale.id, before, calls };
  }

  async function expectVoidedAndRefunded(
    saleId: string,
    calls: Array<{ call: string; body: string }>,
    amountPence: number
  ): Promise<void> {
    expect(await saleRow(saleId)).toEqual({
      status: "voided",
      refunded_pence: 0,
      stripe_payment_intent_id: piFor(saleId),
    });
    const refunds = refundCalls(calls);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.get("payment_intent")).toBe(piFor(saleId));
    expect(refunds[0]!.get("amount")).toBe(String(amountPence));
    expect(await refundTxs(saleId)).toEqual([
      { amount_pence: amountPence, status: "pending", stripe_id: `re_idem_void-refund:${saleId}` },
    ]);
    expect(await ledgerStatuses(saleId)).toEqual(["voided"]);

    const outcome = await webhookOutcome(saleId);
    expect(outcome).toMatchObject({ entity_type: "sale", entity_id: saleId, outcome: "succeeded" });
    expect(JSON.parse(String(outcome.changes_json))).toEqual({ status: ["pending", "voided"] });
    expect(JSON.parse(outcome.details_json)).toMatchObject({
      resolved: true,
      booking_completed: false,
      sale_refund_owed: true,
      sale_refunded: true,
    });
    expect(outcome.details_json).not.toContain(piFor(saleId));
  }

  it("a QR payment landing on a booking cancelled meanwhile is voided and refunded", async () => {
    const t = await setup();
    const id = await booking(t);
    // A booking-only commission row, as older bookings carry: the payment for
    // the till sale must not settle it.
    await env.DB.prepare(
      `INSERT INTO bw_commission_ledger (id, shop_id, booking_id, services_amount_pence, commission_amount_pence, commission_bearer, status)
       VALUES (?, ?, ?, 1250, 125, 'shop', 'pending')`
    )
      .bind(crypto.randomUUID(), t.shop, id)
      .run();
    const { saleId, before, calls } = await lateLanding(t, id, () =>
      env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run()
    );
    expect(before.ledger).toHaveLength(1);

    await expectVoidedAndRefunded(saleId, calls, 1250);
    expect(await bookingSnapshot(id)).toEqual(before);
    expect((await bookingRow(id))?.status).toBe("cancelled");
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });

    // Stripe's refund message completes the refund record and leaves the
    // booking and its deposit alone.
    const done = await postEvent({
      id: evtId(),
      type: "charge.refunded",
      data: { object: { payment_intent: piFor(saleId), amount: 1250, amount_refunded: 1250 } },
    });
    expect(done.status).toBe(200);
    expect(await refundTxs(saleId)).toEqual([
      { amount_pence: 1250, status: "completed", stripe_id: `re_idem_void-refund:${saleId}` },
    ]);
    expect((await saleRow(saleId))?.status).toBe("voided");
    expect(await bookingSnapshot(id)).toEqual(before);
  });

  it("the same when the booking was marked completed by hand", async () => {
    const t = await setup();
    const id = await booking(t);
    const { saleId, before, calls } = await lateLanding(t, id, () =>
      env.DB.prepare("UPDATE bookings SET status = 'completed' WHERE id = ?").bind(id).run()
    );

    await expectVoidedAndRefunded(saleId, calls, 1250);
    expect(await bookingSnapshot(id)).toEqual(before);
    // Still the hand completion: no sale's money was written to it.
    expect(await bookingRow(id)).toEqual({ status: "completed", amount_pence: 2500, commission_pence: 0 });
    expect((await stateRow(id))?.completed_at ?? null).toBeNull();
  });

  it("the same when it was swept to no_show, and its stock goes back", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const { saleId, before, calls } = await lateLanding(
      t,
      id,
      () => env.DB.prepare("UPDATE bookings SET status = 'no_show' WHERE id = ?").bind(id).run(),
      { items: [{ type: "product", productId: product, quantity: 1 }] }
    );

    // The QR charge was 2500 + 1000 less the 1250 deposit.
    await expectVoidedAndRefunded(saleId, calls, 2250);
    expect(await bookingSnapshot(id)).toEqual(before);
    expect((await bookingRow(id))?.status).toBe("no_show");
    expect(await stockQty(t.shop, product)).toBe(5);
  });

  it("the same when the deposit it credited was refunded or disputed meanwhile", async () => {
    for (const depositStatus of ["refunded", "disputed"]) {
      const t = await setup();
      const id = await booking(t);
      const { saleId, before, calls } = await lateLanding(t, id, () =>
        env.DB.prepare("UPDATE bw_transactions SET status = ? WHERE booking_id = ? AND type = 'deposit'")
          .bind(depositStatus, id)
          .run()
      );

      await expectVoidedAndRefunded(saleId, calls, 1250);
      expect(await bookingSnapshot(id), depositStatus).toEqual(before);
      expect((await bookingRow(id))?.status, depositStatus).toBe("confirmed");
      expect(await depositTx(id), depositStatus).toEqual({ sale_id: null, status: depositStatus });

      // The shop takes payment again, now for the full price.
      const again = await takeQr(t, id);
      expect(again, depositStatus).toMatchObject({ deposit_credit_pence: 0, due_now_pence: 2500 });
      vi.restoreAllMocks();
    }
  });

  it("a refund Stripe fails once answers 500, and the redelivery finishes the same refund", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeQr(t, id);
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
    const before = await bookingSnapshot(id);
    let failures = 1;
    const calls = spyStripe((url) => {
      if (!url.endsWith("/v1/refunds") || failures === 0) return null;
      failures--;
      return Response.json({ error: { message: "stripe down" } }, { status: 500 });
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const event = evtId();

    expect((await paid(t, sale.id, id, event)).status).toBe(500);
    // Released, so Stripe's retry is processed rather than taken as a duplicate.
    expect(await dedupeRow(event)).toBeNull();
    // The void and the owed refund's record stand; the refund has no id yet.
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await refundTxs(sale.id)).toEqual([{ amount_pence: 1250, status: "pending", stripe_id: null }]);
    expect(await bookingSnapshot(id)).toEqual(before);
    expect(refundCalls(calls)).toHaveLength(1);
    const failed = await webhookOutcome(sale.id);
    expect(failed).toMatchObject({ shop_id: t.shop, entity_type: "sale", outcome: "failed" });
    expect(JSON.parse(failed.details_json)).toMatchObject({ booking_completed: false, sale_refund_owed: true });

    expect((await paid(t, sale.id, id, event)).status).toBe(200);
    const refunds = calls.filter((c) => c.call === "POST /v1/refunds");
    // The failed call and the retry: the same refund, under the same key.
    expect(refunds.map((c) => c.idem)).toEqual([`void-refund:${sale.id}`, `void-refund:${sale.id}`]);
    expect(new URLSearchParams(refunds[1]!.body).get("amount")).toBe("1250");
    expect(await refundTxs(sale.id)).toEqual([
      { amount_pence: 1250, status: "pending", stripe_id: `re_idem_void-refund:${sale.id}` },
    ]);
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await bookingSnapshot(id)).toEqual(before);
  });
});

describe("a payment message delivered again", () => {
  it("a redelivered payment message changes nothing more", async () => {
    const t = await setup();

    // Settled: the same event again, then a new event for the same payment.
    const id = await booking(t);
    const sale = await takeQr(t, id);
    const event = evtId();
    expect((await paid(t, sale.id, id, event)).status).toBe(200);
    const settledBooking = await bookingSnapshot(id);
    const settledSale = await saleSnapshot(sale.id);

    // Voided and refunded: the same.
    const closed = await booking(t);
    const late = await takeQr(t, closed);
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(closed).run();
    const lateEvent = evtId();
    expect((await paid(t, late.id, closed, lateEvent)).status).toBe(200);
    const closedBooking = await bookingSnapshot(closed);
    const voidedSale = await saleSnapshot(late.id);
    expect(voidedSale.sale).toMatchObject({ status: "voided" });

    const calls = spyStripe();
    for (const [saleId, bookingId, sameEvent] of [
      [sale.id, id, event],
      [late.id, closed, lateEvent],
    ] as const) {
      const again = await paid(t, saleId, bookingId, sameEvent);
      expect(again.status).toBe(200);
      expect(await again.json()).toEqual({ received: true, duplicate: true });
      expect((await paid(t, saleId, bookingId)).status).toBe(200);
    }

    expect(calls).toEqual([]);
    expect(await bookingSnapshot(id)).toEqual(settledBooking);
    expect(await saleSnapshot(sale.id)).toEqual(settledSale);
    expect(await bookingSnapshot(closed)).toEqual(closedBooking);
    expect(await saleSnapshot(late.id)).toEqual(voidedSale);
    expect(await refundTxs(late.id)).toHaveLength(1);
  });

  it("a database failure while settling answers 500, voids nothing, and Stripe's retry completes the booking", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeQr(t, id);
    const before = await bookingSnapshot(id);
    const event = evtId();
    const calls = spyStripe();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    // Only the settling write fails: a void would still go through, so a
    // failure mistaken for a late payment would show as a voided sale.
    await env.DB.prepare(
      `CREATE TRIGGER fail_booking_settle BEFORE UPDATE ON sales
       WHEN OLD.id = '${sale.id}' AND NEW.status = 'completed'
       BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`
    ).run();
    try {
      expect((await paid(t, sale.id, id, event)).status).toBe(500);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_booking_settle").run();
    }
    expect((await saleRow(sale.id))?.status).toBe("pending");
    expect(await bookingSnapshot(id)).toEqual(before);
    expect(calls).toEqual([]);
    const scopes = logged.mock.calls.map((c) => (JSON.parse(String(c[0])) as { scope?: string }).scope);
    expect(scopes).toContain("webhook.stripe_handler");

    expect((await paid(t, sale.id, id, event)).status).toBe(200);
    expect((await saleRow(sale.id))?.status).toBe("completed");
    expect((await bookingRow(id))?.status).toBe("completed");
    expect(calls).toEqual([]);
  });
});

describe("a Stripe dashboard refund of a QR sale", () => {
  /** Sale value refunded and the negative (reversal) commission rows. */
  async function refundedOf(saleId: string) {
    const sale = await env.DB.prepare("SELECT refunded_pence FROM sales WHERE id = ?").bind(saleId).first<{ refunded_pence: number }>();
    const { results } = await env.DB.prepare(
      `SELECT services_amount_pence, retail_amount_pence, commission_amount_pence FROM bw_commission_ledger
        WHERE sale_id = ? AND commission_amount_pence < 0 ORDER BY rowid`
    )
      .bind(saleId)
      .all<{ services_amount_pence: number; retail_amount_pence: number; commission_amount_pence: number }>();
    return { refunded_pence: Number(sale?.refunded_pence), reversals: results };
  }

  /** charge.refunded as the Stripe dashboard sends it: no return row of ours. */
  function dashboardRefund(saleId: string, charged: number, refunded: number): Promise<Response> {
    return postEvent({
      id: evtId(),
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: piFor(saleId),
          amount: charged,
          amount_refunded: refunded,
          refunds: { data: [{ id: `re_dash_${saleId.slice(0, 8)}_${refunded}` }] },
        },
      },
    });
  }

  /** 2500 booked, the 1250 deposit credited and a 500 tip: the QR took 1750,
   *  of which 1250 is sale value (the till's part of the service). */
  async function paidBookingQr(t: Till): Promise<string> {
    const id = await booking(t);
    const sale = await takeQr(t, id, { tip_pence: 500 });
    expect(sale.due_now_pence).toBe(1750);
    expect((await paid(t, sale.id, id)).status).toBe(200);
    return sale.id;
  }

  const REVERSAL_ON_1250 = calculateCommissionPence(1250, 0.1).commission_pence;

  it("a partial refund of a booking QR sale counts no more than the till's part as refunded", async () => {
    const t = await setup();
    const saleId = await paidBookingQr(t);

    expect((await dashboardRefund(saleId, 1750, 1500)).status).toBe(200);
    expect(await refundedOf(saleId)).toEqual({
      refunded_pence: 1250,
      reversals: [{ services_amount_pence: -1250, retail_amount_pence: 0, commission_amount_pence: -REVERSAL_ON_1250 }],
    });

    // The rest of the charge back later: nothing more of it is sale value.
    expect((await dashboardRefund(saleId, 1750, 1750)).status).toBe(200);
    expect((await refundedOf(saleId)).refunded_pence).toBe(1250);
    expect((await refundedOf(saleId)).reversals).toHaveLength(1);
  });

  it("a full refund of a booking QR sale in one go counts the till's part only", async () => {
    const t = await setup();
    const saleId = await paidBookingQr(t);

    expect((await dashboardRefund(saleId, 1750, 1750)).status).toBe(200);
    expect(await refundedOf(saleId)).toEqual({
      refunded_pence: 1250,
      reversals: [{ services_amount_pence: -1250, retail_amount_pence: 0, commission_amount_pence: -REVERSAL_ON_1250 }],
    });
  });

  it("a counter QR sale still counts up to its whole sale value", async () => {
    const t = await setup();
    const res = await send(
      new Request(`https://booking.test/booking/shops/${t.shop}/sales`, {
        method: "POST",
        headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          tender: "stripe",
          ...STRIPE_URLS,
          tip_pence: 500,
          items: [{ type: "service", serviceId: t.service, quantity: 1 }],
        }),
      })
    );
    const json = (await res.json()) as SaleJson;
    expect(res.status, json.error).toBe(200);
    expect(json.sale.total_pence).toBe(3000);
    const paidCounter = await postEvent({
      id: evtId(),
      type: "payment_intent.succeeded",
      data: { object: { id: piFor(json.sale.id), metadata: { saleId: json.sale.id, shopId: t.shop, type: "sale" } } },
    });
    expect(paidCounter.status).toBe(200);

    expect((await dashboardRefund(json.sale.id, 3000, 3000)).status).toBe(200);
    expect((await refundedOf(json.sale.id)).refunded_pence).toBe(2500);
  });
});

describe("a deposit payment that lands after a cash booking sale", () => {
  it("leaves the sale's commission record owed, not settled", async () => {
    const t = await setup();
    // A confirmed booking whose deposit Checkout is still open: nothing paid
    // yet, so Take payment credits nothing.
    const id = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
         booking_date, start_time, end_time, status, amount_pence)
       VALUES (?, ?, ?, ?, 'Sam Carter', 'sam@test.local', '2099-12-02', '19:00', '19:30', 'confirmed', 2500)`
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
      .bind(crypto.randomUUID(), id, t.shop, `cs_late_${id.slice(0, 8)}`)
      .run();
    const res = await take(t, id, { tender: "cash" });
    const json = (await res.json()) as SaleJson;
    expect(res.status, json.error).toBe(200);
    expect(json.sale).toMatchObject({ status: "completed", deposit_credit_pence: 0 });
    expect(await ledgerStatuses(json.sale.id)).toEqual(["pending"]);

    // The deposit's own payment lands now.
    const landed = await postEvent({
      id: evtId(),
      type: "payment_intent.succeeded",
      data: { object: { id: `pi_late_${id.slice(0, 8)}`, metadata: { bookingId: id, shopId: t.shop, type: "booking_deposit" } } },
    });
    expect(landed.status).toBe(200);
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
    // Cash commission is owed until the shop settles it: never "transferred".
    expect(await ledgerStatuses(json.sale.id)).toEqual(["pending"]);
  });
});
