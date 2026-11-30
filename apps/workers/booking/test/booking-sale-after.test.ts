/**
 * A booking sale after it completed its booking (take payment on a booking).
 *
 * A completed booking sale is refunded, never voided, so a booking is never
 * left completed with a voided sale; an unpaid QR one can still be voided and
 * leaves the booking open. A till refund gives back at most what was taken at
 * the till: the deposit part was paid online, and is refunded in Stripe. The
 * deposit is credited against the sale's services first (then its products,
 * when it is worth more than the services), so each part refunds what the
 * till took for it, in any order, and the commission reversed follows. A
 * refund or dispute of the deposit's own charge marks the deposit and its
 * booking-only commission rows, and leaves the sale, its money and its
 * commission record as they were.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateCommissionPence } from "@repo/utils";
import worker from "../src/index";
import { voidSale } from "../src/lib/sale-void";
import {
  depositRequest,
  refundRequestRow,
  saleRefundBody,
  seedProduct,
  seedService,
  seedShop,
  seedStaff,
  tokenFor,
} from "./helpers";

const SECRET = "whsec_test";
const encoder = new TextEncoder();
const STRIPE_URLS = { success_url: "https://shop.test/done", cancel_url: "https://shop.test/cancel" };
const evtId = () => `evt_bsa_${crypto.randomUUID().slice(0, 12)}`;
const depositPi = (bookingId: string) => `pi_dep_${bookingId.slice(0, 8)}`;
const salePi = (saleId: string) => `pi_bsa_${saleId.slice(0, 8)}`;
const BOOKING_SALE_VOID = "This sale completed a booking. Refund it instead.";
const NOTHING_LEFT = "Nothing left to refund on this sale";

interface Till {
  shop: string;
  staff: string;
  service: string;
  /** The owner: voids and approves refunds. */
  token: string;
  /** A staff member: files refund requests. */
  staffToken: string;
}

/** A Connect-enabled shop: commission 10%, retail commission 20%. */
async function setup(name = "After Completion Barbers"): Promise<Till> {
  const shop = await seedShop(name);
  await env.DB.prepare(
    "UPDATE shops SET stripe_connect_account_id = 'acct_bsa1', commission_rate = 0.10, retail_commission_rate = 0.20 WHERE id = ?"
  )
    .bind(shop)
    .run();
  const staff = await seedStaff(shop);
  return {
    shop,
    staff,
    service: await seedService(shop),
    token: await tokenFor("admin", shop),
    staffToken: await tokenFor("staff", shop),
  };
}

let slot = 0;

/** A 2500p booking with a captured 1250p deposit, paid by its own PI. */
async function booking(t: Till): Promise<string> {
  const id = crypto.randomUUID();
  const hour = String(9 + (slot++ % 10)).padStart(2, "0");
  await env.DB.prepare(
    `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
       booking_date, start_time, end_time, status, amount_pence)
     VALUES (?, ?, ?, ?, 'Sam Carter', 'sam@test.local', '2099-12-02', ?, ?, 'confirmed', 2500)`
  )
    .bind(id, t.shop, t.staff, t.service, `${hour}:00`, `${hour}:30`)
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence,
       deposit_application_fee_pence, deposit_paid_at, stripe_payment_intent_id, updated_at)
     VALUES (?, ?, 'online', 1250, ?, datetime('now'), ?, datetime('now'))`
  )
    .bind(id, t.shop, calculateCommissionPence(1250, 0.1).commission_pence, depositPi(id))
    .run();
  await env.DB.prepare(
    `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
     VALUES (?, ?, ?, 'deposit', 1250, 'captured', ?)`
  )
    .bind(crypto.randomUUID(), id, t.shop, depositPi(id))
    .run();
  return id;
}

async function send(request: Request, e: unknown = env): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(request as never, e as never, ctx as never);
  await waitOnExecutionContext(ctx);
  return res as unknown as Response;
}

function post(path: string, token: string, body: unknown, e: unknown = env): Promise<Response> {
  return send(
    new Request(`https://booking.test${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    e
  );
}

interface SaleJson {
  success: boolean;
  error?: string;
  sale: { id: string; status: string; total_pence: number; deposit_credit_pence: number; due_now_pence: number };
}

/** Ring a sale: on `bookingId` when given (take payment), cash unless told otherwise. */
async function ring(t: Till, bookingId: string | null, body: Record<string, unknown> = {}): Promise<SaleJson["sale"]> {
  const res = await post(`/booking/shops/${t.shop}/sales`, t.token, {
    tender: "cash",
    ...STRIPE_URLS,
    ...(bookingId ? { booking_id: bookingId } : {}),
    ...body,
  });
  const json = (await res.json()) as SaleJson;
  expect(res.status, json.error).toBe(200);
  return json.sale;
}

async function postEvent(event: Record<string, unknown>): Promise<Response> {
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
    })
  );
}

/** A booking sale that completed its booking: cash, or a QR sale whose payment landed. */
async function completedBookingSale(
  t: Till,
  bookingId: string,
  tender: "cash" | "stripe"
): Promise<string> {
  const sale = await ring(t, bookingId, { tender });
  if (tender === "stripe") {
    const res = await postEvent({
      id: evtId(),
      type: "payment_intent.succeeded",
      data: {
        object: { id: salePi(sale.id), metadata: { saleId: sale.id, shopId: t.shop, type: "sale", bookingId } },
      },
    });
    expect(res.status).toBe(200);
  }
  expect((await saleRow(sale.id))?.status, tender).toBe("completed");
  expect((await bookingRow(bookingId))?.status, tender).toBe("completed");
  return sale.id;
}

function voidRoute(t: Till, saleId: string): Promise<Response> {
  return post(`/booking/shops/${t.shop}/sales/${saleId}/void`, t.token, {});
}

/** File a refund request (as staff), through the real route. */
function fileRefund(
  t: Till,
  saleId: string,
  lines: Array<{ sale_item_id: string; quantity: number }>
): Promise<Response> {
  return post(`/booking/shops/${t.shop}/refund-requests`, t.staffToken, {
    kind: "sale",
    sale_id: saleId,
    lines,
    reason: "the customer was not happy with the cut",
  });
}

interface RefundData {
  refund_pence: number;
  customer_refund_pence: number;
  commission_reversal_pence: number;
  status: string;
  fully_refunded: boolean;
}

/** File a refund request and approve it (as the owner); both must succeed. */
async function refund(
  t: Till,
  saleId: string,
  lines: Array<{ sale_item_id: string; quantity: number }>
): Promise<RefundData & { requested_pence: number }> {
  const filed = await fileRefund(t, saleId, lines);
  const request = (await filed.json()) as { error?: string; data: { id: string; amount_pence: number } };
  expect(filed.status, request.error).toBe(201);
  const res = await post(`/booking/shops/${t.shop}/sales/${saleId}/refund`, t.token, {
    refund_request_id: request.data.id,
  });
  const json = (await res.json()) as { error?: string; data: RefundData & { id: string } };
  expect(res.status, json.error).toBe(200);
  // The return's own id says nothing about the money.
  const { id: returnId, ...data } = json.data;
  expect(returnId).toMatch(/.+/);
  return { requested_pence: request.data.amount_pence, ...data };
}

async function saleRow(id: string) {
  return env.DB.prepare("SELECT status, refunded_pence, deposit_credit_pence FROM sales WHERE id = ?")
    .bind(id)
    .first<{ status: string; refunded_pence: number; deposit_credit_pence: number }>();
}

async function bookingRow(id: string) {
  return env.DB.prepare("SELECT status FROM bookings WHERE id = ?").bind(id).first<{ status: string }>();
}

/** The sale's line for a catalogue service or product. */
async function lineId(saleId: string, catalogueId: string): Promise<string> {
  const row = await env.DB.prepare(
    "SELECT id FROM sale_items WHERE sale_id = ?1 AND (service_id = ?2 OR product_id = ?2) LIMIT 1"
  )
    .bind(saleId, catalogueId)
    .first<{ id: string }>();
  expect(row, `no line for ${catalogueId}`).not.toBeNull();
  return row!.id;
}

/** A service at its own price (seedService's are all 2500). */
async function seedPricedService(shop: string, pricePence: number): Promise<string> {
  const id = await seedService(shop);
  await env.DB.prepare("UPDATE services SET price_pence = ? WHERE id = ?").bind(pricePence, id).run();
  return id;
}

/** The sale's returns, oldest first. */
async function returnsOf(saleId: string) {
  const { results } = await env.DB.prepare(
    "SELECT refund_pence, commission_reversal_pence FROM sale_returns WHERE sale_id = ? ORDER BY rowid"
  )
    .bind(saleId)
    .all<{ refund_pence: number; commission_reversal_pence: number }>();
  return results;
}

/** What each returned line recorded: services first, then in the order returned. */
async function lineRefunds(saleId: string) {
  const { results } = await env.DB.prepare(
    `SELECT si.item_type, ri.refund_pence, ri.restocked
       FROM sale_return_items ri
       JOIN sale_returns sr ON sr.id = ri.return_id
       JOIN sale_items si ON si.id = ri.sale_item_id
      WHERE sr.sale_id = ?
      ORDER BY si.item_type DESC, ri.rowid`
  )
    .bind(saleId)
    .all<{ item_type: string; refund_pence: number; restocked: number }>();
  return results;
}

/** A DB that runs `competitor` just before the refund's record batch (the
 *  first batch after the return row's INSERT is prepared). */
function beforeRecordBatch(competitor: () => Promise<unknown>): { db: D1Database; fired: () => boolean } {
  let sawReturn = false;
  let fired = false;
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          if (/INSERT INTO sale_returns /.test(sql)) sawReturn = true;
          return target.prepare(sql);
        };
      }
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (sawReturn && !fired) {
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
  return { db, fired: () => fired };
}

/** The negative ledger rows a refund wrote, oldest first. */
async function reversals(saleId: string) {
  const { results } = await env.DB.prepare(
    `SELECT services_amount_pence, retail_amount_pence, commission_amount_pence, status
       FROM bw_commission_ledger
      WHERE sale_id = ? AND (services_amount_pence < 0 OR retail_amount_pence < 0)
      ORDER BY rowid`
  )
    .bind(saleId)
    .all<{ services_amount_pence: number; retail_amount_pence: number; commission_amount_pence: number; status: string }>();
  return results;
}

async function depositTx(bookingId: string) {
  return env.DB.prepare("SELECT sale_id, status FROM bw_transactions WHERE booking_id = ? AND type = 'deposit'")
    .bind(bookingId)
    .first<{ sale_id: string | null; status: string }>();
}

/** The sale with its money rows, ledger and returns, whole. */
async function saleSnapshot(saleId: string) {
  const sale = await env.DB.prepare("SELECT * FROM sales WHERE id = ?").bind(saleId).first();
  const items = await env.DB.prepare("SELECT * FROM sale_items WHERE sale_id = ? ORDER BY id").bind(saleId).all();
  const money = await env.DB.prepare("SELECT * FROM bw_transactions WHERE sale_id = ? ORDER BY id").bind(saleId).all();
  const ledger = await env.DB.prepare("SELECT * FROM bw_commission_ledger WHERE sale_id = ? ORDER BY id")
    .bind(saleId)
    .all();
  const returns = await env.DB.prepare("SELECT * FROM sale_returns WHERE sale_id = ? ORDER BY id").bind(saleId).all();
  return { sale, items: items.results, money: money.results, ledger: ledger.results, returns: returns.results };
}

/** The booking, its state row and its booking-only money and ledger rows, whole. */
async function bookingSnapshot(id: string) {
  const bookingRec = await env.DB.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first();
  const state = await env.DB.prepare("SELECT * FROM bw_booking_state WHERE booking_id = ?").bind(id).first();
  const money = await env.DB.prepare("SELECT * FROM bw_transactions WHERE booking_id = ? AND sale_id IS NULL ORDER BY id")
    .bind(id)
    .all();
  const ledger = await env.DB.prepare(
    "SELECT * FROM bw_commission_ledger WHERE booking_id = ? AND sale_id IS NULL ORDER BY id"
  )
    .bind(id)
    .all();
  return { booking: bookingRec, state, money: money.results, ledger: ledger.results };
}

async function stockQty(shop: string, product: string): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT quantity FROM stock_levels WHERE shop_id = ? AND product_id = ? AND variant_id IS NULL"
  )
    .bind(shop, product)
    .first<{ quantity: number }>();
  return Number(row?.quantity ?? 0);
}

/** Every call the worker makes to Stripe. */
function spyStripe(): string[] {
  const calls: string[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith("https://api.stripe.com/")) calls.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
    return real(input, init);
  });
  return calls;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("voiding a booking sale", () => {
  it("a completed cash booking sale cannot be voided", async () => {
    const t = await setup();
    // The own card machine is record-only too, and refused the same way.
    for (const tender of ["cash", "card_external"]) {
      const id = await booking(t);
      const sale = await ring(t, id, { tender });
      expect((await saleRow(sale.id))?.status, tender).toBe("completed");
      const beforeSale = await saleSnapshot(sale.id);
      const beforeBooking = await bookingSnapshot(id);

      const res = await voidRoute(t, sale.id);
      expect(res.status, tender).toBe(400);
      expect(await res.json(), tender).toEqual({ success: false, error: BOOKING_SALE_VOID });
      expect(await saleSnapshot(sale.id), tender).toEqual(beforeSale);
      expect(await bookingSnapshot(id), tender).toEqual(beforeBooking);
      expect((await bookingRow(id))?.status, tender).toBe("completed");
    }
  });

  it("the void itself refuses a completed booking sale, not only the route's check", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    const beforeSale = await saleSnapshot(sale.id);
    const beforeBooking = await bookingSnapshot(id);

    expect(await voidSale(env.DB, t.shop, sale.id, null)).toEqual({ claimed: false, before: "completed" });
    expect(await saleSnapshot(sale.id)).toEqual(beforeSale);
    expect(await bookingSnapshot(id)).toEqual(beforeBooking);
    // No reversing movement put the product back.
    expect(await stockQty(t.shop, product)).toBe(4);
  });

  it("a pending QR booking sale can be voided, and the booking stays open", async () => {
    const t = await setup();
    const id = await booking(t);
    const before = await bookingSnapshot(id);
    const sale = await ring(t, id, { tender: "stripe" });
    expect(sale.status).toBe("pending");

    const res = await voidRoute(t, sale.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await bookingSnapshot(id)).toEqual(before);
    expect((await bookingRow(id))?.status).toBe("confirmed");

    // Still open: the balance can be taken again, with the deposit credited.
    const again = await ring(t, id);
    expect(again).toMatchObject({ status: "completed", deposit_credit_pence: 1250, due_now_pence: 1250 });
  });
});

describe("staff cancelling an unpaid QR payment for a booking", () => {
  const ADMIN_ONLY = { success: false, error: "Admin role required" };
  const staffVoid = (t: Till, saleId: string) => post(`/booking/shops/${t.shop}/sales/${saleId}/void`, t.staffToken, {});

  it("staff can void a pending booking QR sale, and Take payment then works again", async () => {
    const t = await setup();
    const id = await booking(t);
    const before = await bookingSnapshot(id);
    const sale = await ring(t, id, { tender: "stripe" });
    expect(sale.status).toBe("pending");

    const res = await staffVoid(t, sale.id);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect((await saleRow(sale.id))?.status).toBe("voided");
    expect(await bookingSnapshot(id)).toEqual(before);

    // Recorded as any void is, with the staff member as the actor.
    const { results } = await env.DB.prepare(
      "SELECT actor_type, outcome, changes_json FROM audit_log WHERE action = 'pos.void' AND phase = 'outcome' AND entity_id = ?"
    )
      .bind(sale.id)
      .all<{ actor_type: string; outcome: string; changes_json: string }>();
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ actor_type: "staff", outcome: "succeeded" });
    expect(JSON.parse(results[0]!.changes_json)).toEqual({ status: ["pending", "voided"] });

    const again = await ring(t, id);
    expect(again).toMatchObject({ status: "completed", deposit_credit_pence: 1250, due_now_pence: 1250 });
  });

  it("every other void is still the owner's", async () => {
    const t = await setup();
    // A booking QR sale whose payment landed.
    const paidQr = await completedBookingSale(t, await booking(t), "stripe");
    // A cash booking sale.
    const cashBooking = await completedBookingSale(t, await booking(t), "cash");
    // A counter QR sale still waiting, and a counter cash sale.
    const counterQr = (await ring(t, null, { tender: "stripe", items: [{ type: "service", serviceId: t.service, quantity: 1 }] })).id;
    const counterCash = (await ring(t, null, { items: [{ type: "service", serviceId: t.service, quantity: 1 }] })).id;
    expect((await saleRow(counterQr))?.status).toBe("pending");

    for (const [name, saleId] of Object.entries({ paidQr, cashBooking, counterQr, counterCash, missing: crypto.randomUUID() })) {
      const before = await saleRow(saleId);
      const res = await staffVoid(t, saleId);
      expect(res.status, name).toBe(403);
      expect(await res.json(), name).toEqual(ADMIN_ONLY);
      expect(await saleRow(saleId), name).toEqual(before);
    }
  });
});

describe("refunding a booking sale at the till", () => {
  const SERVICE_ON_1250 = calculateCommissionPence(1250, 0.1).commission_pence;
  const PRODUCT_ON_1000 = calculateCommissionPence(1000, 0.2).commission_pence;

  it("the service part of a booking sale refunds only what was paid at the till", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await ring(t, id);
    const service = await lineId(sale.id, t.service);

    // The whole 2500 service line. The 1250 deposit paid online is credited
    // against the service first, so 1250 of it was taken at the till.
    const done = await refund(t, sale.id, [{ sale_item_id: service, quantity: 1 }]);
    expect(done).toEqual({
      requested_pence: 1250,
      refund_pence: 1250,
      customer_refund_pence: 1250,
      commission_reversal_pence: SERVICE_ON_1250,
      status: "completed",
      // The deposit part is still paid: the sale is not refunded in full.
      fully_refunded: false,
    });
    expect(await reversals(sale.id)).toEqual([
      { services_amount_pence: -1250, retail_amount_pence: 0, commission_amount_pence: -SERVICE_ON_1250, status: "pending" },
    ]);
    // The return and its line both record what actually came back.
    expect(await returnsOf(sale.id)).toEqual([{ refund_pence: 1250, commission_reversal_pence: SERVICE_ON_1250 }]);
    expect(await lineRefunds(sale.id)).toEqual([{ item_type: "service", refund_pence: 1250, restocked: 0 }]);
    expect(await saleRow(sale.id)).toEqual({ status: "completed", refunded_pence: 1250, deposit_credit_pence: 1250 });
    const money = await env.DB.prepare("SELECT amount_pence, status FROM bw_transactions WHERE sale_id = ? AND type = 'refund'")
      .bind(sale.id)
      .all();
    expect(money.results).toEqual([{ amount_pence: 1250, status: "completed" }]);
    // The booking and its deposit are left as they were.
    expect((await bookingRow(id))?.status).toBe("completed");
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
  });

  it("a product added to a booking sale is refundable in full, before or after the service", async () => {
    const t = await setup();
    expect(SERVICE_ON_1250 + PRODUCT_ON_1000).toBe(325);
    for (const order of [
      ["service", "product"],
      ["product", "service"],
    ] as const) {
      const label = order.join(" then ");
      const id = await booking(t);
      const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
      const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
      expect(await stockQty(t.shop, product), label).toBe(4);
      const line = { service: await lineId(sale.id, t.service), product: await lineId(sale.id, product) };
      const expected = {
        service: { refund_pence: 1250, commission_reversal_pence: SERVICE_ON_1250 },
        product: { refund_pence: 1000, commission_reversal_pence: PRODUCT_ON_1000 },
      };

      for (const kind of order) {
        const done = await refund(t, sale.id, [{ sale_item_id: line[kind], quantity: 1 }]);
        expect(done, `${label}: ${kind}`).toMatchObject(expected[kind]);
      }

      const rows = await reversals(sale.id);
      expect(rows.reduce((sum, r) => sum + r.commission_amount_pence, 0), label).toBe(-325);
      expect(await lineRefunds(sale.id), label).toEqual([
        { item_type: "service", refund_pence: 1250, restocked: 0 },
        { item_type: "product", refund_pence: 1000, restocked: 1 },
      ]);
      expect(await saleRow(sale.id), label).toMatchObject({ status: "completed", refunded_pence: 2250 });
      // The product went back on the shelf either way.
      expect(await stockQty(t.shop, product), label).toBe(5);
    }
    // Two whole sale-and-refund flows in one test: past the 5 s default when
    // every workspace's suite runs at once (the pre-push check).
  }, 30_000);

  it("refunding both lines in one request gives the same totals", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(sale.due_now_pence).toBe(2250);

    const done = await refund(t, sale.id, [
      { sale_item_id: await lineId(sale.id, t.service), quantity: 1 },
      { sale_item_id: await lineId(sale.id, product), quantity: 1 },
    ]);
    expect(done).toMatchObject({
      requested_pence: 2250,
      refund_pence: 2250,
      commission_reversal_pence: SERVICE_ON_1250 + PRODUCT_ON_1000,
    });
    expect(await reversals(sale.id)).toEqual([
      {
        services_amount_pence: -1250,
        retail_amount_pence: -1000,
        commission_amount_pence: -(SERVICE_ON_1250 + PRODUCT_ON_1000),
        status: "pending",
      },
    ]);
    expect(await lineRefunds(sale.id)).toEqual([
      { item_type: "service", refund_pence: 1250, restocked: 0 },
      { item_type: "product", refund_pence: 1000, restocked: 1 },
    ]);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 2250 });
    expect(await stockQty(t.shop, product)).toBe(5);
  });

  it("nothing is refundable on the service once its till part is refunded, while the product still is", async () => {
    const t = await setup();
    const id = await booking(t);
    const extra = await seedPricedService(t.shop, 1000);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    // Booked service 2500 + another service 1000 + a product 1000. The 1250
    // deposit is credited against the services, so 2250 of them and the
    // whole product were taken at the till.
    const sale = await ring(t, id, {
      items: [
        { type: "service", serviceId: extra, quantity: 1, staffId: t.staff },
        { type: "product", productId: product, quantity: 1 },
      ],
    });
    expect(sale.due_now_pence).toBe(3250);
    const booked = await lineId(sale.id, t.service);
    const extraLine = await lineId(sale.id, extra);

    const first = await refund(t, sale.id, [{ sale_item_id: booked, quantity: 1 }]);
    expect(first).toMatchObject({
      refund_pence: 2250,
      commission_reversal_pence: calculateCommissionPence(2250, 0.1).commission_pence,
      fully_refunded: false,
    });
    const after = await saleSnapshot(sale.id);

    // The other service is refused when filed...
    const filed = await fileRefund(t, sale.id, [{ sale_item_id: extraLine, quantity: 1 }]);
    expect(filed.status).toBe(400);
    expect(await filed.json()).toEqual({ success: false, error: NOTHING_LEFT });
    // ...and when a waiting request for it is approved.
    const waiting = await saleRefundBody(t.shop, sale.id, [{ sale_item_id: extraLine, quantity: 1 }]);
    const approved = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, waiting);
    expect(approved.status).toBe(400);
    expect(await approved.json()).toEqual({ success: false, error: NOTHING_LEFT });
    expect(await saleSnapshot(sale.id)).toEqual(after);
    // The owner declines it, so the next request can be filed.
    const declined = await post(
      `/booking/shops/${t.shop}/refund-requests/${waiting.refund_request_id}/decline`,
      t.token,
      {}
    );
    expect(declined.status).toBe(200);

    // The product still comes back in full, and goes back on the shelf.
    const last = await refund(t, sale.id, [{ sale_item_id: await lineId(sale.id, product), quantity: 1 }]);
    expect(last).toMatchObject({ refund_pence: 1000, commission_reversal_pence: PRODUCT_ON_1000 });
    expect(await stockQty(t.shop, product)).toBe(5);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 3250 });
  });

  it("a deposit larger than the service value spills onto the products", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    // A 2100 discount on 2500 + 1000: the service is worth 1000 after its
    // 1500 share, the product 400 after its 600. The 1250 deposit credits the
    // service's 1000 first and then 250 of the product, so only the product's
    // last 150 was taken at the till.
    const sale = await ring(t, id, {
      discount_pence: 2100,
      items: [{ type: "product", productId: product, quantity: 1 }],
    });
    expect(sale).toMatchObject({ total_pence: 1400, deposit_credit_pence: 1250, due_now_pence: 150 });
    const service = await lineId(sale.id, t.service);

    const filed = await fileRefund(t, sale.id, [{ sale_item_id: service, quantity: 1 }]);
    expect(filed.status).toBe(400);
    expect(await filed.json()).toEqual({ success: false, error: NOTHING_LEFT });

    const done = await refund(t, sale.id, [{ sale_item_id: await lineId(sale.id, product), quantity: 1 }]);
    const commission = calculateCommissionPence(150, 0.2).commission_pence;
    expect(done).toMatchObject({ requested_pence: 150, refund_pence: 150, commission_reversal_pence: commission });
    expect(await reversals(sale.id)).toEqual([
      { services_amount_pence: 0, retail_amount_pence: -150, commission_amount_pence: -commission, status: "pending" },
    ]);
    expect(await lineRefunds(sale.id)).toEqual([{ item_type: "product", refund_pence: 150, restocked: 1 }]);
    expect(await stockQty(t.shop, product)).toBe(5);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 150 });

    // Still nothing on the service.
    const again = await fileRefund(t, sale.id, [{ sale_item_id: service, quantity: 1 }]);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ success: false, error: NOTHING_LEFT });
  });

  it("a customer who bore the commission gets their share back, never more than they paid at the till", async () => {
    const t = await setup();
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(t.shop).run();
    const id = await booking(t);
    // 2500 plus the 250 fee, less the 1250 deposit: 1500 paid at the till.
    const sale = await ring(t, id);
    expect(sale).toMatchObject({ total_pence: 2750, deposit_credit_pence: 1250, due_now_pence: 1500 });

    const done = await refund(t, sale.id, [{ sale_item_id: await lineId(sale.id, t.service), quantity: 1 }]);
    expect(done).toMatchObject({
      requested_pence: 1250 + SERVICE_ON_1250,
      refund_pence: 1250,
      commission_reversal_pence: SERVICE_ON_1250,
      customer_refund_pence: 1250 + SERVICE_ON_1250,
    });
    expect(done.customer_refund_pence).toBeLessThanOrEqual(sale.due_now_pence);
    const money = await env.DB.prepare("SELECT amount_pence FROM bw_transactions WHERE sale_id = ? AND type = 'refund'")
      .bind(sale.id)
      .all();
    expect(money.results).toEqual([{ amount_pence: 1250 + SERVICE_ON_1250 }]);
  });

  it("two refunds racing on the service part cannot both take it", async () => {
    const t = await setup();
    const id = await booking(t);
    const extra = await seedPricedService(t.shop, 1000);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, {
      items: [
        { type: "service", serviceId: extra, quantity: 1, staffId: t.staff },
        { type: "product", productId: product, quantity: 1 },
      ],
    });
    const booked = await lineId(sale.id, t.service);
    const { refund_request_id } = await saleRefundBody(t.shop, sale.id, [{ sale_item_id: booked, quantity: 1 }]);
    const rival = await saleRefundBody(t.shop, sale.id, [{ sale_item_id: await lineId(sale.id, extra), quantity: 1 }]);

    // This refund priced the booked service at the whole 2250 the services
    // took at the till. Before it records, a refund of the other service
    // (1000) lands. Together they would refund 3250 of services, past their
    // 2250, even though the sale's whole till part (3250) is not exceeded.
    let competitor: Response | null = null;
    const { db, fired } = beforeRecordBatch(async () => {
      competitor = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, rival);
    });
    const res = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, { refund_request_id }, {
      ...env,
      DB: db,
    });
    expect(fired(), "the record batch never ran").toBe(true);
    expect(competitor!.status).toBe(200);
    expect(((await competitor!.json()) as { data: RefundData }).data.refund_pence).toBe(1000);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: "This sale changed while refunding. Reload and try again." });
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 1000 });
    const claimed = await env.DB.prepare("SELECT returned_quantity AS q FROM sale_items WHERE id = ?")
      .bind(booked)
      .first<{ q: number }>();
    expect(claimed?.q).toBe(0);

    // Tried again, the booked service gives back what is left of the services.
    const again = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, { refund_request_id });
    const json = (await again.json()) as { error?: string; data: RefundData };
    expect(again.status, json.error).toBe(200);
    expect(json.data.refund_pence).toBe(1250);
    expect(await saleRow(sale.id)).toMatchObject({ refunded_pence: 2250 });
  });

  it("money refunded without lines (a Stripe dashboard refund) comes off the services first", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { tender: "stripe", items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(sale.due_now_pence).toBe(2250);
    const paid = await postEvent({
      id: evtId(),
      type: "payment_intent.succeeded",
      data: { object: { id: salePi(sale.id), metadata: { saleId: sale.id, shopId: t.shop, type: "sale", bookingId: id } } },
    });
    expect(paid.status).toBe(200);
    // 500 of the 2250 QR charge refunded in the Stripe dashboard: booked
    // against the sale with no lines.
    const dashboard = await postEvent({
      id: evtId(),
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: salePi(sale.id),
          amount: 2250,
          amount_refunded: 500,
          refunds: { data: [{ id: `re_dash_${sale.id.slice(0, 8)}` }] },
        },
      },
    });
    expect(dashboard.status).toBe(200);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 500 });

    // Both lines at the till: each part fits (1250 + 1000), but only 1750 of
    // the till part is left, so the 500 comes off the services.
    const done = await refund(t, sale.id, [
      { sale_item_id: await lineId(sale.id, t.service), quantity: 1 },
      { sale_item_id: await lineId(sale.id, product), quantity: 1 },
    ]);
    expect(done).toMatchObject({
      refund_pence: 1750,
      commission_reversal_pence: calculateCommissionPence(750, 0.1).commission_pence + PRODUCT_ON_1000,
      status: "pending",
    });
    expect(await lineRefunds(sale.id)).toEqual([
      { item_type: "service", refund_pence: 750, restocked: 0 },
      { item_type: "product", refund_pence: 1000, restocked: 1 },
    ]);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 2250 });
  });

  it("a refund that a concurrent one would push into the deposit is refused, from a stale read", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    const service = await lineId(sale.id, t.service);
    const { refund_request_id } = await saleRefundBody(t.shop, sale.id, [{ sale_item_id: service, quantity: 1 }]);

    // 1500 is booked against the sale without lines (as the webhook books a
    // Stripe-dashboard refund) after this request's checks read
    // refunded_pence 0, and before its record. With this refund's 1250 the
    // sale would be refunded past the 2250 taken at the till.
    const { db, fired } = beforeRecordBatch(async () => {
      await env.DB.prepare("UPDATE sales SET refunded_pence = 1500 WHERE id = ?").bind(sale.id).run();
    });
    const res = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, { refund_request_id }, {
      ...env,
      DB: db,
    });
    expect(fired(), "the record batch never ran").toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: "This sale changed while refunding. Reload and try again." });
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 1500 });
    expect(await reversals(sale.id)).toEqual([]);
    const returned = await env.DB.prepare("SELECT returned_quantity AS q FROM sale_items WHERE id = ?")
      .bind(service)
      .first<{ q: number }>();
    expect(returned?.q).toBe(0);
  });

  it("a counter sale's refund pricing is unchanged", async () => {
    const t = await setup();
    // Three 1000p lines and a 1p discount: each line's share of the discount
    // rounds to 0, so the lines price at 3000 against the 2999 left. The cap
    // takes the refund to 2999, while the commission reversal and the line
    // records stay on the lines' 3000, exactly as before: the per-type
    // limits are for booking sales.
    const products = [
      await seedProduct(t.shop, { retailPence: 1000, stock: 5 }),
      await seedProduct(t.shop, { retailPence: 1000, stock: 5 }),
      await seedProduct(t.shop, { retailPence: 1000, stock: 5 }),
    ];
    const sale = await ring(t, null, {
      discount_pence: 1,
      items: products.map((productId) => ({ type: "product", productId, quantity: 1 })),
    });
    expect(await saleRow(sale.id)).toMatchObject({ deposit_credit_pence: 0 });
    const lines: string[] = [];
    for (const p of products) lines.push(await lineId(sale.id, p));

    const done = await refund(
      t,
      sale.id,
      lines.map((sale_item_id) => ({ sale_item_id, quantity: 1 }))
    );
    const commission = calculateCommissionPence(3000, 0.2).commission_pence;
    expect(done).toEqual({
      requested_pence: 2999,
      refund_pence: 2999,
      customer_refund_pence: 2999,
      commission_reversal_pence: commission,
      status: "completed",
      fully_refunded: true,
    });
    expect(await reversals(sale.id)).toEqual([
      { services_amount_pence: 0, retail_amount_pence: -3000, commission_amount_pence: -commission, status: "pending" },
    ]);
    expect(await lineRefunds(sale.id)).toEqual([
      { item_type: "product", refund_pence: 1000, restocked: 1 },
      { item_type: "product", refund_pence: 1000, restocked: 1 },
      { item_type: "product", refund_pence: 1000, restocked: 1 },
    ]);
    expect(await saleRow(sale.id)).toMatchObject({ status: "refunded", refunded_pence: 2999 });
  });
});

describe("the deposit's charge refunded or disputed after the booking sale", () => {
  it("a deposit refunded in Stripe after completion marks the deposit only", async () => {
    for (const tender of ["cash", "stripe"] as const) {
      const t = await setup();
      const id = await booking(t);
      // A booking-only commission row, as older bookings carry: it is the
      // deposit's, so the refund marks it, exactly as a dispute does.
      await env.DB.prepare(
        `INSERT INTO bw_commission_ledger (id, shop_id, booking_id, services_amount_pence, commission_amount_pence, commission_bearer, status)
         VALUES (?, ?, ?, 1250, 125, 'shop', 'pending')`
      )
        .bind(crypto.randomUUID(), t.shop, id)
        .run();
      const saleId = await completedBookingSale(t, id, tender);
      const before = await saleSnapshot(saleId);
      const calls = spyStripe();

      const res = await postEvent({
        id: evtId(),
        type: "charge.refunded",
        data: { object: { payment_intent: depositPi(id), amount: 1250, amount_refunded: 1250 } },
      });
      expect(res.status, tender).toBe(200);

      expect(await depositTx(id), tender).toEqual({ sale_id: null, status: "refunded" });
      expect(await saleRow(saleId), tender).toEqual({ status: "completed", refunded_pence: 0, deposit_credit_pence: 1250 });
      // The sale, its money, its ledger row and its returns: all as they were.
      expect(await saleSnapshot(saleId), tender).toEqual(before);
      const bookingLedger = (await bookingSnapshot(id)).ledger as Array<{ status: string }>;
      expect(bookingLedger.map((r) => r.status), tender).toEqual(["refunded"]);
      expect((await bookingRow(id))?.status, tender).toBe("completed");
      expect(calls, tender).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it("a deposit disputed after completion marks the deposit only", async () => {
    for (const tender of ["cash", "stripe"] as const) {
      const t = await setup();
      const id = await booking(t);
      // A booking-only commission row, as older bookings carry: it is the
      // deposit's, so the dispute still marks it.
      await env.DB.prepare(
        `INSERT INTO bw_commission_ledger (id, shop_id, booking_id, services_amount_pence, commission_amount_pence, commission_bearer, status)
         VALUES (?, ?, ?, 1250, 125, 'shop', 'pending')`
      )
        .bind(crypto.randomUUID(), t.shop, id)
        .run();
      const saleId = await completedBookingSale(t, id, tender);
      const before = await saleSnapshot(saleId);
      const calls = spyStripe();

      const res = await postEvent({
        id: evtId(),
        type: "charge.dispute.created",
        data: { object: { id: `dp_${id.slice(0, 8)}`, charge: `ch_${id.slice(0, 8)}`, payment_intent: depositPi(id) } },
      });
      expect(res.status, tender).toBe(200);

      expect(await depositTx(id), tender).toEqual({ sale_id: null, status: "disputed" });
      expect(await saleRow(saleId), tender).toEqual({ status: "completed", refunded_pence: 0, deposit_credit_pence: 1250 });
      expect(await saleSnapshot(saleId), tender).toEqual(before);
      const bookingLedger = (await bookingSnapshot(id)).ledger as Array<{ status: string }>;
      expect(bookingLedger.map((r) => r.status), tender).toEqual(["disputed"]);
      expect((await bookingRow(id))?.status, tender).toBe("completed");
      // The deposit's row already holds its PI, so Stripe is not asked.
      expect(calls, tender).toEqual([]);
      vi.restoreAllMocks();
    }
  });
});

describe("a deposit counted in a sale is not refunded through the app", () => {
  const COUNTED = "This deposit was counted in a sale. Refund the sale from the Sales page, or refund the deposit in the Stripe dashboard.";

  /** Take payment, then the owner sets the booking to Cancelled (the API
   *  worker's plain status change does this to a completed booking). */
  async function paidThenCancelled(t: Till, tender: "cash" | "stripe"): Promise<string> {
    const id = await booking(t);
    await completedBookingSale(t, id, tender);
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
    return id;
  }

  it("a refund request for the deposit is refused", async () => {
    for (const tender of ["cash", "stripe"] as const) {
      const t = await setup();
      const id = await paidThenCancelled(t, tender);
      const res = await post(`/booking/shops/${t.shop}/refund-requests`, t.token, {
        kind: "deposit",
        booking_id: id,
        reason: "the customer asked for the deposit back",
      });
      expect(res.status, tender).toBe(400);
      expect(await res.json(), tender).toEqual({ success: false, error: COUNTED });
      const filed = await env.DB.prepare("SELECT COUNT(*) AS n FROM refund_requests WHERE booking_id = ?")
        .bind(id)
        .first<{ n: number }>();
      expect(filed?.n, tender).toBe(0);
    }
  });

  it("approving a deposit refund on the cancel route is refused and moves no money", async () => {
    const t = await setup();
    const id = await paidThenCancelled(t, "cash");
    const requestId = await depositRequest(t.shop, id);
    const before = await bookingSnapshot(id);
    const calls = spyStripe();

    const res = await post(`/booking/shops/${t.shop}/bookings/${id}/cancel`, t.token, {
      refundDeposit: true,
      refund_request_id: requestId,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: COUNTED });
    expect(calls).toEqual([]);
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
    expect(await bookingSnapshot(id)).toEqual(before);
    // The request was not claimed: it still waits for a decision.
    expect((await refundRequestRow(requestId))?.status).toBe("pending");
  });

  it("a QR payment still waiting does not count the deposit yet", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await ring(t, id, { tender: "stripe" });
    expect(sale.status).toBe("pending");
    const res = await post(`/booking/shops/${t.shop}/refund-requests`, t.token, {
      kind: "deposit",
      booking_id: id,
      reason: "the customer asked for the deposit back",
    });
    expect(res.status).toBe(201);
  });
});

describe("the sale detail's refund limits", () => {
  async function limits(t: Till, saleId: string): Promise<unknown> {
    const res = await send(
      new Request(`https://booking.test/booking/shops/${t.shop}/sales/${saleId}`, {
        headers: { Authorization: `Bearer ${t.token}` },
      })
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { data: { refund_limits: unknown } }).data.refund_limits;
  }

  it("the sale detail gives a booking sale's refund limits per part", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(await limits(t, sale.id)).toEqual({ services_pence: 1250, retail_pence: 1000, total_pence: 2250 });
    await refund(t, sale.id, [{ sale_item_id: await lineId(sale.id, t.service), quantity: 1 }]);
    expect(await limits(t, sale.id)).toEqual({ services_pence: 0, retail_pence: 1000, total_pence: 1000 });
  });

  it("the parts are not bounded by money refunded without lines; the whole room is sent beside them", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { tender: "stripe", items: [{ type: "product", productId: product, quantity: 1 }] });
    const paid = await postEvent({
      id: evtId(),
      type: "payment_intent.succeeded",
      data: { object: { id: salePi(sale.id), metadata: { saleId: sale.id, shopId: t.shop, type: "sale", bookingId: id } } },
    });
    expect(paid.status).toBe(200);
    // 750 of the 2250 QR charge refunded in the Stripe dashboard, with no lines.
    const dashboard = await postEvent({
      id: evtId(),
      type: "charge.refunded",
      data: {
        object: {
          payment_intent: salePi(sale.id),
          amount: 2250,
          amount_refunded: 750,
          refunds: { data: [{ id: `re_dash_${sale.id.slice(0, 8)}` }] },
        },
      },
    });
    expect(dashboard.status).toBe(200);
    expect(await saleRow(sale.id)).toMatchObject({ refunded_pence: 750 });
    expect(await limits(t, sale.id)).toEqual({ services_pence: 1250, retail_pence: 1000, total_pence: 1500 });

    // The panel caps a service-only selection at 1250; the server prices it the same.
    const filed = await fileRefund(t, sale.id, [{ sale_item_id: await lineId(sale.id, t.service), quantity: 1 }]);
    const body = (await filed.json()) as { error?: string; data: { amount_pence: number } };
    expect(filed.status, body.error).toBe(201);
    expect(body.data.amount_pence).toBe(1250);
  });

  it("a counter sale has no refund limits", async () => {
    const t = await setup();
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, null, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(await limits(t, sale.id)).toBeNull();
  });
});
