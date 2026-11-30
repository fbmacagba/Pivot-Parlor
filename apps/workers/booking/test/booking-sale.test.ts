/**
 * Taking a booking's balance at the till (cash, own card machine, or nothing
 * to pay). The till's sale with a booking_id adds the booked service at its
 * agreed price, takes the deposit already paid off, records one sale tied to
 * the booking and completes the booking with it.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { calculateCommissionPence } from "@repo/utils";
import worker from "../src/index";
import { computeCommission } from "../src/lib/sales-core";
import { ALREADY_PAID_MESSAGE, NOT_FOUND_MESSAGE, NOT_OPEN_MESSAGE } from "../src/lib/booking-sale";
import { dispatch } from "./request";
import { seedProduct, seedService, seedShop, seedStaff, tokenFor } from "./helpers";
import { entriesFor } from "./audit-helpers";

interface Till {
  shop: string;
  staff: string;
  service: string;
  token: string;
}

/** commission_rate 10%, retail_commission_rate 20%: distinct on purpose. */
async function setup(name = "Take Payment Barbers"): Promise<Till> {
  const shop = await seedShop(name);
  await env.DB.prepare("UPDATE shops SET commission_rate = 0.10, retail_commission_rate = 0.20 WHERE id = ?")
    .bind(shop)
    .run();
  const staff = await seedStaff(shop);
  return { shop, staff, service: await seedService(shop), token: await tokenFor("staff", shop) };
}

let slot = 0;

interface BookingOpts {
  status?: string;
  /** Deposit in pence; null means the booking has no deposit and no state row at all. */
  deposit?: number | null;
  txStatus?: string;
}

/** A 2500p booking with a captured 1250p deposit unless told otherwise. */
async function booking(t: Till, o: BookingOpts = {}): Promise<string> {
  const id = crypto.randomUUID();
  // One staff member cannot hold two bookings at the same start time.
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
    .bind(crypto.randomUUID(), id, t.shop, deposit, o.txStatus ?? "captured", `cs_dep_${id.slice(0, 8)}`)
    .run();
  return id;
}

interface SaleJson {
  success: boolean;
  error?: string;
  sale: {
    id: string;
    status: string;
    booking_id: string | null;
    subtotal_pence: number;
    discount_pence: number;
    tip_pence: number;
    commission_pence: number;
    total_pence: number;
    deposit_credit_pence: number;
    due_now_pence: number;
    tender_type: string;
    payment_url: string | null;
  };
}

async function take(
  t: Till,
  bookingId: string | undefined,
  body: Record<string, unknown> = {},
  e: unknown = env
): Promise<Response> {
  const init: RequestInit = {
    method: "POST",
    headers: { Authorization: `Bearer ${t.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tender: "cash", ...(bookingId ? { booking_id: bookingId } : {}), ...body }),
  };
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    new Request(`https://booking.test/booking/shops/${t.shop}/sales`, init) as never,
    e as never,
    ctx as never
  );
  await waitOnExecutionContext(ctx);
  return res as unknown as Response;
}

async function takeOk(t: Till, bookingId: string | undefined, body: Record<string, unknown> = {}) {
  const res = await take(t, bookingId, body);
  const json = (await res.json()) as SaleJson;
  expect(res.status, json.error).toBe(200);
  return json.sale;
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

async function saleRow(id: string) {
  return env.DB.prepare("SELECT * FROM sales WHERE id = ?").bind(id).first<Record<string, unknown>>();
}

async function saleTxs(saleId: string) {
  const { results } = await env.DB.prepare("SELECT type, amount_pence, status FROM bw_transactions WHERE sale_id = ?")
    .bind(saleId)
    .all<{ type: string; amount_pence: number; status: string }>();
  return results;
}

async function depositTx(bookingId: string) {
  return env.DB.prepare("SELECT sale_id, status FROM bw_transactions WHERE booking_id = ? AND type = 'deposit'")
    .bind(bookingId)
    .first<{ sale_id: string | null; status: string }>();
}

async function ledgerFor(saleId: string) {
  const { results } = await env.DB.prepare("SELECT * FROM bw_commission_ledger WHERE sale_id = ?")
    .bind(saleId)
    .all<Record<string, unknown>>();
  return results;
}

async function salesFor(bookingId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE booking_id = ?")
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

async function saleDetails(shop: string, saleId: string): Promise<Record<string, unknown>> {
  const rows = await entriesFor({ action: "pos.sale", shopId: shop, entityId: saleId });
  const outcome = rows.find((r) => r.phase === "outcome");
  return JSON.parse(String(outcome?.details_json ?? "null")) as Record<string, unknown>;
}

/** The booking is exactly as seeded: open, unpaid, nothing stamped, no sale. */
async function expectUntouched(id: string, status = "confirmed"): Promise<void> {
  expect(await bookingRow(id)).toEqual({ status, amount_pence: 2500, commission_pence: 0 });
  expect((await stateRow(id))?.completed_at ?? null).toBeNull();
  expect(await salesFor(id)).toBe(0);
}

const COMMISSION_ON_2500 = calculateCommissionPence(2500, 0.1).commission_pence;

describe("POST /booking/shops/:shopId/sales with a booking_id", () => {
  it("cash completes the booking and records the sale with the deposit credit", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeOk(t, id);

    expect(sale).toMatchObject({
      status: "completed",
      booking_id: id,
      subtotal_pence: 2500,
      total_pence: 2500,
      deposit_credit_pence: 1250,
      due_now_pence: 1250,
      tender_type: "cash",
    });
    expect(await saleRow(sale.id)).toMatchObject({
      booking_id: id,
      status: "completed",
      tender_type: "cash",
      subtotal_pence: 2500,
      total_pence: 2500,
      deposit_credit_pence: 1250,
      // Defaults from the booking.
      staff_id: t.staff,
      customer_name: "Sam Carter",
      customer_email: "sam@test.local",
    });
    const { results: items } = await env.DB.prepare(
      "SELECT item_type, service_id, quantity, unit_price_pence, staff_id FROM sale_items WHERE sale_id = ?"
    )
      .bind(sale.id)
      .all();
    expect(items).toEqual([
      { item_type: "service", service_id: t.service, quantity: 1, unit_price_pence: 2500, staff_id: t.staff },
    ]);
    // The tender is the money taken today, not the whole total.
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: 1250, status: "captured" }]);

    expect(await bookingRow(id)).toEqual({ status: "completed", amount_pence: 2500, commission_pence: COMMISSION_ON_2500 });
    const state = await stateRow(id);
    expect(state?.completed_at).toBeTruthy();
    expect(state?.total_amount_pence).toBe(2500);
    // The deposit stays a booking-only row (spec "What is recorded").
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });

    const ledger = await ledgerFor(sale.id);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      booking_id: id,
      sale_id: sale.id,
      services_amount_pence: 2500,
      retail_amount_pence: 0,
      commission_amount_pence: COMMISSION_ON_2500,
      status: "pending",
    });

    expect(await saleDetails(t.shop, sale.id)).toEqual({
      tender: "cash",
      lines: 1,
      total_pence: 2500,
      booking_id: id,
      deposit_credit_pence: 1250,
    });
  });

  it("own card machine does the same", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeOk(t, id, { tender: "card_external" });

    expect(sale).toMatchObject({ status: "completed", tender_type: "card_external", due_now_pence: 1250 });
    expect(await saleRow(sale.id)).toMatchObject({ tender_type: "card_external", deposit_credit_pence: 1250 });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: 1250, status: "captured" }]);
    expect((await bookingRow(id))?.status).toBe("completed");
    expect((await stateRow(id))?.completed_at).toBeTruthy();
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "captured" });
    expect((await ledgerFor(sale.id))[0]).toMatchObject({ commission_amount_pence: COMMISSION_ON_2500, status: "pending" });
  });

  it("extras, a tip and a discount are added to the same sale", async () => {
    const t = await setup();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, costPence: 300, stock: 5 });
    const sale = await takeOk(t, id, {
      items: [{ type: "product", productId: product, quantity: 1, staffId: t.staff }],
      tip_pence: 200,
      discount_pence: 100,
    });

    const c = computeCommission({
      servicesPence: 2500,
      retailPence: 1000,
      discountPence: 100,
      commissionRate: 0.1,
      retailCommissionRate: 0.2,
    });
    const total = 3500 - 100 + 200;
    expect(sale).toMatchObject({
      subtotal_pence: 3500,
      discount_pence: 100,
      tip_pence: 200,
      total_pence: total,
      deposit_credit_pence: 1250,
      due_now_pence: total - 1250,
    });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: total - 1250, status: "captured" }]);
    expect((await ledgerFor(sale.id))[0]).toMatchObject({
      services_amount_pence: c.discountedServicesPence,
      retail_amount_pence: c.discountedRetailPence,
      commission_amount_pence: c.commissionPence,
      status: "pending",
    });
    expect(await bookingRow(id)).toEqual({ status: "completed", amount_pence: total, commission_pence: c.commissionPence });
    expect((await stateRow(id))?.total_amount_pence).toBe(total);
    expect(await stockQty(t.shop, product)).toBe(4);
    const { results: items } = await env.DB.prepare("SELECT item_type FROM sale_items WHERE sale_id = ? ORDER BY item_type DESC")
      .bind(sale.id)
      .all<{ item_type: string }>();
    expect(items.map((i) => i.item_type)).toEqual(["service", "product"]);
  });

  it("a customer-bears-commission shop adds its fee and still takes the deposit off", async () => {
    const t = await setup();
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(t.shop).run();
    const id = await booking(t);
    const sale = await takeOk(t, id);

    const total = 2500 + COMMISSION_ON_2500;
    expect(sale).toMatchObject({
      commission_pence: COMMISSION_ON_2500,
      total_pence: total,
      deposit_credit_pence: 1250,
      due_now_pence: total - 1250,
    });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: total - 1250, status: "captured" }]);
    expect(await bookingRow(id)).toEqual({ status: "completed", amount_pence: total, commission_pence: COMMISSION_ON_2500 });
  });

  it("a customer-bears shop with a deposit, an extra, a discount and a tip: the due amount agrees with the till", async () => {
    const t = await setup();
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(t.shop).run();
    const id = await booking(t);
    const product = await seedProduct(t.shop, { retailPence: 1000, costPence: 300, stock: 5 });
    const sale = await takeOk(t, id, {
      items: [{ type: "product", productId: product, quantity: 1, staffId: t.staff }],
      tip_pence: 200,
      discount_pence: 100,
    });
    // The same literal figures are asserted by bookingTotals in the website's
    // bookingMode.test.ts ("agrees with the booking worker"): booked 2500
    // (service rate 0.1), product 1000 (retail rate 0.2), discount 100, tip
    // 200, deposit 1250 -> fee 437, total 4037, due now 2787.
    expect(sale).toMatchObject({ commission_pence: 437, total_pence: 4037, deposit_credit_pence: 1250, due_now_pence: 2787 });
  });

  it("nothing to pay completes the booking with no tender transaction", async () => {
    const t = await setup();
    // Any tender is accepted when nothing is due; the sale is recorded as cash.
    for (const tender of ["card_external", "stripe"]) {
      const id = await booking(t, { deposit: 2500 });
      const sale = await takeOk(t, id, { tender });
      expect(sale, tender).toMatchObject({
        status: "completed",
        tender_type: "cash",
        total_pence: 2500,
        deposit_credit_pence: 2500,
        due_now_pence: 0,
        payment_url: null,
      });
      expect(await saleRow(sale.id), tender).toMatchObject({ tender_type: "cash", deposit_credit_pence: 2500 });
      expect(await saleTxs(sale.id), tender).toEqual([]);
      expect((await bookingRow(id))?.status, tender).toBe("completed");
      expect((await stateRow(id))?.completed_at, tender).toBeTruthy();
      expect((await ledgerFor(sale.id))[0], tender).toMatchObject({
        commission_amount_pence: COMMISSION_ON_2500,
        status: "pending",
      });
    }
  });

  it("a discount below the deposit is refused", async () => {
    const t = await setup();
    const id = await booking(t);
    const res = await take(t, id, { discount_pence: 1251 });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      success: false,
      error: "The discount cannot take the total below the deposit already paid.",
    });
    await expectUntouched(id);

    // Down to the deposit exactly is allowed: nothing is left to pay.
    const sale = await takeOk(t, id, { discount_pence: 1250 });
    expect(sale).toMatchObject({ total_pence: 1250, deposit_credit_pence: 1250, due_now_pence: 0, tender_type: "cash" });
    expect(await saleTxs(sale.id)).toEqual([]);
  });

  it("a second Take payment on the same booking is refused", async () => {
    const t = await setup();
    const id = await booking(t);

    // A double press: the other press completes the booking after this one
    // passed its checks and just before this one claims the booking.
    let competitor: Response | null = null;
    const res = await take(
      t,
      id,
      {},
      racingFlip(async () => {
        competitor = await take(t, id);
      })
    );
    expect(competitor!.status).toBe(200);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: ALREADY_PAID_MESSAGE });
    expect(await salesFor(id)).toBe(1);
    expect((await bookingRow(id))?.status).toBe("completed");

    // Pressed again later: the booking is no longer open, still one sale.
    const again = await take(t, id);
    expect(again.status).toBe(400);
    expect(await again.json()).toEqual({ success: false, error: NOT_OPEN_MESSAGE });
    expect(await salesFor(id)).toBe(1);
  });

  it("a deposit refunded between the quote and the claim is not credited", async () => {
    const t = await setup();
    const id = await booking(t);
    const res = await take(
      t,
      id,
      {},
      racingFlip(async () => {
        await env.DB.prepare("UPDATE bw_transactions SET status = 'refunded' WHERE booking_id = ? AND type = 'deposit'")
          .bind(id)
          .run();
      })
    );
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      success: false,
      error: "The deposit changed while payment was being taken. Open Take payment again.",
    });
    await expectUntouched(id);
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "refunded" });

    // Opened again, the full price is due.
    const sale = await takeOk(t, id);
    expect(sale).toMatchObject({ deposit_credit_pence: 0, due_now_pence: 2500 });
  });

  it("a booking cancelled between the quote and the claim is answered as not open", async () => {
    const t = await setup();
    const id = await booking(t);
    const res = await take(
      t,
      id,
      {},
      racingFlip(async () => {
        await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").bind(id).run();
      })
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: NOT_OPEN_MESSAGE });
    expect(await salesFor(id)).toBe(0);
    expect((await bookingRow(id))?.status).toBe("cancelled");
  });

  it("a staff_id left empty records the booking's staff member", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeOk(t, id, { staff_id: "" });
    expect((await saleRow(sale.id))?.staff_id).toBe(t.staff);
  });

  it("a stock shortage leaves the booking open", async () => {
    const t = await setup();
    const product = await seedProduct(t.shop, { stock: 0 });
    for (const status of ["confirmed", "in_progress"]) {
      const id = await booking(t, { status });
      const res = await take(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
      expect(res.status, status).toBe(400);
      expect(((await res.json()) as { error: string }).error, status).toContain("Not enough stock");
      // Put back to the status it had, not just to "confirmed".
      await expectUntouched(id, status);
    }
  });

  it("a failure while recording the sale puts the booking and the stock back", async () => {
    const t = await setup();
    const id = await booking(t, { status: "in_progress" });
    const product = await seedProduct(t.shop, { stock: 5 });
    await env.DB.prepare(
      `CREATE TRIGGER fail_booking_sale BEFORE INSERT ON sales WHEN NEW.booking_id = '${id}'
       BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END`
    ).run();
    try {
      const res = await take(t, id, { items: [{ type: "product", productId: product, quantity: 1 }] });
      expect(res.status).toBe(500);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_booking_sale").run();
    }
    await expectUntouched(id, "in_progress");
    expect(await stockQty(t.shop, product)).toBe(5);
  });

  it("a refunded deposit means the full price is due", async () => {
    const t = await setup();
    const id = await booking(t, { txStatus: "refunded" });
    const sale = await takeOk(t, id);
    expect(sale).toMatchObject({ total_pence: 2500, deposit_credit_pence: 0, due_now_pence: 2500 });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: 2500, status: "captured" }]);
    expect((await bookingRow(id))?.status).toBe("completed");
    expect(await depositTx(id)).toEqual({ sale_id: null, status: "refunded" });
  });

  it("an in-progress booking completes", async () => {
    const t = await setup();
    const id = await booking(t, { status: "in_progress" });
    const sale = await takeOk(t, id);
    expect(sale).toMatchObject({ status: "completed", booking_id: id, due_now_pence: 1250 });
    expect((await bookingRow(id))?.status).toBe("completed");
    expect((await stateRow(id))?.completed_at).toBeTruthy();
  });

  it("a booking with no deposit at all is paid in full and stamped completed", async () => {
    const t = await setup();
    const id = await booking(t, { deposit: null });
    const sale = await takeOk(t, id);
    expect(sale).toMatchObject({ total_pence: 2500, deposit_credit_pence: 0, due_now_pence: 2500 });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: 2500, status: "captured" }]);
    expect((await bookingRow(id))?.status).toBe("completed");
    const state = await stateRow(id);
    expect(state?.completed_at).toBeTruthy();
    expect(state?.total_amount_pence).toBe(2500);
  });

  it("a booking the quote refuses is refused with the quote's answer", async () => {
    const t = await setup();
    const cancelled = await booking(t, { status: "cancelled" });
    const res = await take(t, cancelled);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: NOT_OPEN_MESSAGE });
    expect(await salesFor(cancelled)).toBe(0);

    const other = await setup("Other Barbers");
    const theirs = await booking(other);
    const notFound = await take(t, theirs);
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({ success: false, error: NOT_FOUND_MESSAGE });
    expect(await salesFor(theirs)).toBe(0);
    expect((await bookingRow(theirs))?.status).toBe("confirmed");
  });

  it("a booking_id that is not text, or is empty, is refused", async () => {
    const t = await setup();
    const product = await seedProduct(t.shop, { stock: 5 });
    for (const bookingId of [42, "", "   "]) {
      const res = await take(t, undefined, {
        booking_id: bookingId,
        items: [{ type: "product", productId: product, quantity: 1 }],
      });
      expect(res.status, JSON.stringify(bookingId)).toBe(400);
      expect(await res.json(), JSON.stringify(bookingId)).toEqual({
        success: false,
        error: "booking_id must be a non-empty string",
      });
    }
    expect(await stockQty(t.shop, product)).toBe(5);
    const sales = await env.DB.prepare("SELECT COUNT(*) AS n FROM sales WHERE shop_id = ?").bind(t.shop).first<{ n: number }>();
    expect(sales?.n).toBe(0);
  });

  it("a counter sale without booking_id is unchanged", async () => {
    const t = await setup();
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await takeOk(t, undefined, { items: [{ type: "product", productId: product, quantity: 1 }] });
    expect(sale).toMatchObject({
      status: "completed",
      booking_id: null,
      total_pence: 1000,
      deposit_credit_pence: 0,
      due_now_pence: 1000,
      tender_type: "cash",
    });
    expect(await saleRow(sale.id)).toMatchObject({ booking_id: null, deposit_credit_pence: 0, staff_id: null });
    expect(await saleTxs(sale.id)).toEqual([{ type: "sale", amount_pence: 1000, status: "captured" }]);
    expect(await saleDetails(t.shop, sale.id)).toEqual({ tender: "cash", lines: 1, total_pence: 1000 });
  });
});

/** env whose DB runs `competitor` just before the route claims the booking. */
function racingFlip(competitor: () => Promise<unknown>): unknown {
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

describe("GET sales list and detail for a booking sale", () => {
  async function get(t: Till, path: string) {
    const res = await dispatch("GET", `/booking/shops/${t.shop}/sales${path}`, {
      headers: { Authorization: `Bearer ${t.token}` },
    });
    return { status: res.status, json: (await res.json()) as { data: Record<string, unknown> & Array<Record<string, unknown>> } };
  }

  it("the list and the detail carry deposit_credit_pence; a credited deposit reads credited", async () => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeOk(t, id);
    const list = await get(t, "");
    expect(list.status).toBe(200);
    expect(list.json.data.find((r) => r.id === sale.id)).toMatchObject({ deposit_credit_pence: 1250, total_pence: 2500 });
    const detail = await get(t, `/${sale.id}`);
    expect(detail.json.data).toMatchObject({ deposit_credit_pence: 1250, deposit_note: "credited" });
  });

  it("a counter sale reads credit 0 and note none", async () => {
    const t = await setup();
    const product = await seedProduct(t.shop, { retailPence: 1000, stock: 5 });
    const sale = await takeOk(t, undefined, { items: [{ type: "product", productId: product, quantity: 1 }] });
    const list = await get(t, "");
    expect(list.json.data.find((r) => r.id === sale.id)).toMatchObject({ deposit_credit_pence: 0 });
    expect((await get(t, `/${sale.id}`)).json.data).toMatchObject({ deposit_credit_pence: 0, deposit_note: "none" });
  });

  it.each(["refunded", "disputed"])("a credited sale whose deposit later became %s says so", async (status) => {
    const t = await setup();
    const id = await booking(t);
    const sale = await takeOk(t, id);
    await env.DB.prepare("UPDATE bw_transactions SET status = ? WHERE booking_id = ? AND type = 'deposit'")
      .bind(status, id)
      .run();
    expect((await get(t, `/${sale.id}`)).json.data).toMatchObject({ deposit_credit_pence: 1250, deposit_note: status });
  });

  it("a sale made when the deposit was already refunded has credit 0 and note none", async () => {
    const t = await setup();
    const id = await booking(t, { txStatus: "refunded" });
    const sale = await takeOk(t, id);
    expect((await get(t, `/${sale.id}`)).json.data).toMatchObject({ deposit_credit_pence: 0, deposit_note: "none" });
  });
});
