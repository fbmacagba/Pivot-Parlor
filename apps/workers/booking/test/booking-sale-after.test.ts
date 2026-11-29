/**
 * A booking sale after it completed its booking (take payment on a booking).
 *
 * A completed booking sale is refunded, never voided, so a booking is never
 * left completed with a voided sale; an unpaid QR one can still be voided and
 * leaves the booking open. A till refund gives back at most what was taken at
 * the till: the deposit part was paid online, and is refunded in Stripe. When
 * the cap cuts a refund short, the commission reversed follows the money
 * refunded. A refund or dispute of the deposit's own charge marks the deposit
 * and leaves the sale, its money and its commission record as they were.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { calculateCommissionPence } from "@repo/utils";
import worker from "../src/index";
import { voidSale } from "../src/lib/sale-void";
import { saleRefundBody, seedProduct, seedService, seedShop, seedStaff, tokenFor } from "./helpers";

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
  sale: { id: string; status: string; deposit_credit_pence: number; due_now_pence: number };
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

async function itemIds(saleId: string): Promise<{ service: string; products: string[] }> {
  const { results } = await env.DB.prepare(
    "SELECT id, item_type, product_id FROM sale_items WHERE sale_id = ? ORDER BY item_type DESC, product_id"
  )
    .bind(saleId)
    .all<{ id: string; item_type: string; product_id: string | null }>();
  return {
    service: results.find((r) => r.item_type === "service")?.id ?? "",
    products: results.filter((r) => r.item_type === "product").map((r) => r.id),
  };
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

describe("refunding a booking sale at the till", () => {
  it("a till refund on a booking sale is capped at what was paid at the till", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await ring(t, id);
    const { service } = await itemIds(sale.id);

    // The whole 2500 service line, of which 1250 was the deposit paid online.
    const done = await refund(t, sale.id, [{ sale_item_id: service, quantity: 1 }]);
    const commission = calculateCommissionPence(1250, 0.1).commission_pence;
    expect(done).toEqual({
      requested_pence: 1250,
      refund_pence: 1250,
      customer_refund_pence: 1250,
      commission_reversal_pence: commission,
      status: "completed",
      // The deposit part is still paid: the sale is not refunded in full.
      fully_refunded: false,
    });
    expect(await reversals(sale.id)).toEqual([
      { services_amount_pence: -1250, retail_amount_pence: 0, commission_amount_pence: -commission, status: "pending" },
    ]);
    expect(await saleRow(sale.id)).toEqual({ status: "completed", refunded_pence: 1250, deposit_credit_pence: 1250 });
    const money = await env.DB.prepare("SELECT amount_pence, status FROM bw_transactions WHERE sale_id = ? AND type = 'refund'")
      .bind(sale.id)
      .all();
    expect(money.results).toEqual([{ amount_pence: 1250, status: "completed" }]);
    // The booking and its deposit are left as they were.
    expect((await bookingRow(id))?.status).toBe("completed");
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
  });

  it("a capped refund across lines reverses commission on the money refunded, split by the same ratio", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(sale.due_now_pence).toBe(2250);
    const { service, products } = await itemIds(sale.id);

    // Priced at 2500 + 1000, capped at the 2250 paid at the till. Retail gets
    // floor(1000 * 2250 / 3500) = 642; services take the rest, 1608.
    const done = await refund(t, sale.id, [
      { sale_item_id: service, quantity: 1 },
      { sale_item_id: products[0]!, quantity: 1 },
    ]);
    const commission =
      calculateCommissionPence(1608, 0.1).commission_pence + calculateCommissionPence(642, 0.2).commission_pence;
    expect(done).toMatchObject({ requested_pence: 2250, refund_pence: 2250, commission_reversal_pence: commission });
    expect(await reversals(sale.id)).toEqual([
      { services_amount_pence: -1608, retail_amount_pence: -642, commission_amount_pence: -commission, status: "pending" },
    ]);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 2250 });
  });

  it("nothing is refundable once the till part is refunded", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    const { service, products } = await itemIds(sale.id);

    // The service line takes the whole 2250 paid at the till.
    const first = await refund(t, sale.id, [{ sale_item_id: service, quantity: 1 }]);
    expect(first).toMatchObject({ refund_pence: 2250, fully_refunded: false });
    const after = await saleSnapshot(sale.id);

    // A second refund, of the product, is refused when filed...
    const filed = await fileRefund(t, sale.id, [{ sale_item_id: products[0]!, quantity: 1 }]);
    expect(filed.status).toBe(400);
    expect(await filed.json()).toEqual({ success: false, error: NOTHING_LEFT });
    // ...and when a waiting request for it is approved.
    const approved = await post(
      `/booking/shops/${t.shop}/sales/${sale.id}/refund`,
      t.token,
      await saleRefundBody(t.shop, sale.id, [{ sale_item_id: products[0]!, quantity: 1 }])
    );
    expect(approved.status).toBe(400);
    expect(await approved.json()).toEqual({ success: false, error: NOTHING_LEFT });

    expect(await saleSnapshot(sale.id)).toEqual(after);
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 2250 });
    expect(await stockQty(t.shop, product)).toBe(4);
  });

  it("a refund that a concurrent one would push into the deposit is refused, from a stale read", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await ring(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
    const { service } = await itemIds(sale.id);
    const { refund_request_id } = await saleRefundBody(t.shop, sale.id, [{ sale_item_id: service, quantity: 1 }]);

    // A concurrent refund of 1000 lands after this request's checks read
    // refunded_pence 0 (and so priced it at the whole 2250), before its record.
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
              await target.prepare("UPDATE sales SET refunded_pence = 1000 WHERE id = ?").bind(sale.id).run();
            }
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const res = await post(`/booking/shops/${t.shop}/sales/${sale.id}/refund`, t.token, { refund_request_id }, {
      ...env,
      DB: db,
    });
    expect(fired, "the record batch never ran").toBe(true);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: "This sale changed while refunding. Reload and try again." });
    expect(await saleRow(sale.id)).toMatchObject({ status: "completed", refunded_pence: 1000 });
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
    // takes the refund to 2999, and the commission reversal stays on the
    // lines' 3000 exactly as before: the ratio split is for booking sales.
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
    const { products: lines } = await itemIds(sale.id);
    expect(lines).toHaveLength(3);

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
    expect(await saleRow(sale.id)).toMatchObject({ status: "refunded", refunded_pence: 2999 });
  });
});

describe("the deposit's charge refunded or disputed after the booking sale", () => {
  it("a deposit refunded in Stripe after completion marks the deposit only", async () => {
    for (const tender of ["cash", "stripe"] as const) {
      const t = await setup();
      const id = await booking(t);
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
