/**
 * Quoting a booking for the till: the booked service at its agreed price,
 * the deposit credit, and the reasons a booking cannot be paid at the till.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dispatch } from "./request";
import { seedService, seedShop, seedStaff, tokenFor } from "./helpers";
import {
  ALREADY_PAID_MESSAGE,
  DEPOSIT_NEEDS_CHECKING,
  LEGACY_HOLD_MESSAGE,
  NOT_FOUND_MESSAGE,
  NOT_OPEN_MESSAGE,
  quoteBookingSale,
} from "../src/lib/booking-sale";

interface Seed {
  shop: string;
  staff: string;
  service: string;
}

async function setup(): Promise<Seed> {
  const shop = await seedShop("Quote Shop");
  return { shop, staff: await seedStaff(shop), service: await seedService(shop) };
}

let slot = 0;

interface Opts {
  status?: string;
  deposit?: "paid" | "none" | "legacy" | "unpaid";
  noTx?: boolean;
  txStatus?: string;
  startTime?: string;
}

/** A booking for 2500p with a 1250p deposit (fee 125p) unless `deposit: "none"`. */
async function booking(s: Seed, o: Opts = {}): Promise<string> {
  const id = crypto.randomUUID();
  const deposit = o.deposit ?? "paid";
  // One staff member cannot hold two bookings at the same start time.
  const startTime = o.startTime ?? `${String(11 + (slot++ % 8)).padStart(2, "0")}:00`;
  await env.DB.prepare(
    `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
       booking_date, start_time, end_time, status, amount_pence)
     VALUES (?, ?, ?, ?, 'Sam Carter', 'sam@test.local', '2099-12-02', ?, '10:30', ?, 2500)`
  )
    .bind(id, s.shop, s.staff, s.service, startTime, o.status ?? "confirmed")
    .run();
  if (deposit === "none") return id;
  const paidAt = deposit === "paid" ? "datetime('now')" : "NULL";
  await env.DB.prepare(
    `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence,
       deposit_application_fee_pence, deposit_paid_at, stripe_payment_intent_id, updated_at)
     VALUES (?, ?, 'online', 1250, 125, ${paidAt}, ?, datetime('now'))`
  )
    .bind(id, s.shop, deposit === "legacy" ? `pi_hold_${id.slice(0, 8)}` : null)
    .run();
  if (o.noTx) return id;
  await env.DB.prepare(
    `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
     VALUES (?, ?, ?, 'deposit', 1250, ?, ?)`
  )
    .bind(
      crypto.randomUUID(),
      id,
      s.shop,
      o.txStatus ?? (deposit === "legacy" ? "pending" : "captured"),
      `cs_q_${id.slice(0, 8)}`
    )
    .run();
  return id;
}

async function sale(s: Seed, bookingId: string, status: string, tender = "cash"): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare(
    `INSERT INTO sales (id, shop_id, booking_id, tender_type, status) VALUES (?, ?, ?, ?, ?)`
  )
    .bind(id, s.shop, bookingId, tender, status)
    .run();
  return id;
}

describe("quoteBookingSale", () => {
  it("a confirmed booking with a paid deposit quotes the booked line and the credit", async () => {
    const s = await setup();
    const id = await booking(s, { startTime: "10:00" });
    const r = await quoteBookingSale(env.DB, s.shop, id);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.status).toBe("confirmed");
    expect(r.quote.customerName).toBe("Sam Carter");
    expect(r.quote.bookingDate).toBe("2099-12-02");
    expect(r.quote.startTime).toBe("10:00");
    expect(r.quote.staffId).toBe(s.staff);
    expect(r.quote.baseLine.item_type).toBe("service");
    expect(r.quote.baseLine.service_id).toBe(s.service);
    expect(r.quote.baseLine.quantity).toBe(1);
    expect(r.quote.baseLine.unit_price_pence).toBe(2500);
    expect(r.quote.baseLine.line_total_pence).toBe(2500);
    expect(r.quote.baseLine.staff_id).toBe(s.staff);
    expect(r.quote.depositCreditPence).toBe(1250);
    expect(r.quote.depositNote).toBe("credited");
    expect(r.quote.depositFeePaidPence).toBe(125);
  });

  it("quotes the shop's commission terms, read as the sale route reads them", async () => {
    const s = await setup();
    const id = await booking(s, { startTime: "10:00" });
    const plain = await quoteBookingSale(env.DB, s.shop, id);
    expect(plain.ok && plain.quote).toMatchObject({ commissionBearer: "shop", commissionRate: 0.1, retailCommissionRate: 0.1 });

    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(s.shop).run();
    await env.DB.prepare("UPDATE shops SET commission_rate = 0.12, retail_commission_rate = 0.25 WHERE id = ?").bind(s.shop).run();
    const custom = await quoteBookingSale(env.DB, s.shop, id);
    expect(custom.ok && custom.quote).toMatchObject({ commissionBearer: "customer", commissionRate: 0.12, retailCommissionRate: 0.25 });
  });

  it("an in-progress booking is quoted too", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { status: "in_progress" }));
    expect(r.ok && r.quote.status).toBe("in_progress");
  });

  it("a booking with no deposit quotes a zero credit", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { deposit: "none" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.depositNote).toBe("none");
    expect(r.quote.depositCreditPence).toBe(0);
    expect(r.quote.depositFeePaidPence).toBe(0);
  });

  it("a refunded deposit earns no credit", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { txStatus: "refunded" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.depositNote).toBe("refunded");
    expect(r.quote.depositCreditPence).toBe(0);
    expect(r.quote.depositFeePaidPence).toBe(0);
  });

  it("a disputed deposit earns no credit", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { txStatus: "disputed" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.depositNote).toBe("disputed");
    expect(r.quote.depositCreditPence).toBe(0);
  });

  it("a booking of another shop is not found", async () => {
    const s = await setup();
    const other = await seedShop("Other Shop");
    const id = await booking(s);
    expect(await quoteBookingSale(env.DB, other, id)).toEqual({ ok: false, status: 404, error: NOT_FOUND_MESSAGE });
    expect(NOT_FOUND_MESSAGE).toBe("Booking not found");
  });

  it("a pending, cancelled, completed or no-show booking is refused", async () => {
    const s = await setup();
    for (const status of ["pending", "cancelled", "completed", "no_show"]) {
      const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { status, deposit: "none" }));
      expect(r, status).toEqual({ ok: false, status: 400, error: NOT_OPEN_MESSAGE });
    }
    expect(NOT_OPEN_MESSAGE).toBe("This booking is not open, so payment cannot be taken for it.");
  });

  it("a booking that already has a live sale is refused", async () => {
    const s = await setup();
    for (const status of ["pending", "completed", "refunded", "disputed"]) {
      const id = await booking(s);
      await sale(s, id, status);
      expect(await quoteBookingSale(env.DB, s.shop, id), status).toEqual({
        ok: false,
        status: 409,
        error: ALREADY_PAID_MESSAGE,
      });
    }
    expect(ALREADY_PAID_MESSAGE).toBe("A payment for this booking is already recorded or in progress.");
  });

  it("a voided sale does not block a new quote", async () => {
    const s = await setup();
    const id = await booking(s);
    await sale(s, id, "voided");
    expect((await quoteBookingSale(env.DB, s.shop, id)).ok).toBe(true);
  });

  it("a deposit marked paid whose transaction is still pending is refused", async () => {
    const s = await setup();
    for (const txStatus of ["pending", "cancelled"]) {
      const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { txStatus }));
      expect(r, txStatus).toEqual({ ok: false, status: 409, error: DEPOSIT_NEEDS_CHECKING });
    }
    expect(DEPOSIT_NEEDS_CHECKING).toBe("This booking's deposit record needs checking before payment can be taken.");
  });

  it("a deposit marked paid with no transaction is refused", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { noTx: true }));
    expect(r).toEqual({ ok: false, status: 409, error: DEPOSIT_NEEDS_CHECKING });
  });

  it("an unpaid flag with a captured transaction quotes no credit", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { deposit: "unpaid", txStatus: "captured" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.quote.depositNote).toBe("none");
    expect(r.quote.depositCreditPence).toBe(0);
  });

  it("a legacy card hold is refused", async () => {
    const s = await setup();
    const r = await quoteBookingSale(env.DB, s.shop, await booking(s, { deposit: "legacy" }));
    expect(r).toEqual({ ok: false, status: 400, error: LEGACY_HOLD_MESSAGE });
    expect(LEGACY_HOLD_MESSAGE).toBe(
      "This booking holds a card hold from the old deposit flow. Complete it with Mark as completed."
    );
  });
});

describe("GET /booking/shops/:shop/sales/booking-quote/:id", () => {
  it("answers a staff token with the quote, and 401 without a token", async () => {
    const s = await setup();
    const id = await booking(s, { startTime: "10:00" });
    const path = `/booking/shops/${s.shop}/sales/booking-quote/${id}`;
    const res = await dispatch("GET", path, { headers: { Authorization: `Bearer ${await tokenFor("staff", s.shop)}` } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      success: true,
      data: {
        booking_id: id,
        status: "confirmed",
        customer_name: "Sam Carter",
        booking_date: "2099-12-02",
        start_time: "10:00",
        staff_id: s.staff,
        service_id: s.service,
        service_name: expect.any(String),
        base_price_pence: 2500,
        deposit_credit_pence: 1250,
        deposit_note: "credited",
        // The shop bears the commission: the till adds no fee, so staff are
        // not sent the shop's rates.
        commission_bearer: "shop",
      },
    });
    expect((await dispatch("GET", path)).status).toBe(401);
  });

  it("sends the commission rates only when the customer bears the commission", async () => {
    const s = await setup();
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, commission_bearer) VALUES (?, 'customer')").bind(s.shop).run();
    await env.DB.prepare("UPDATE shops SET commission_rate = 0.12, retail_commission_rate = 0.25 WHERE id = ?").bind(s.shop).run();
    const id = await booking(s);
    const res = await dispatch("GET", `/booking/shops/${s.shop}/sales/booking-quote/${id}`, {
      headers: { Authorization: `Bearer ${await tokenFor("staff", s.shop)}` },
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toMatchObject({
      commission_bearer: "customer",
      commission_rate: 0.12,
      retail_commission_rate: 0.25,
    });
  });

  it("names the sale when an unpaid QR payment holds the booking, and only then", async () => {
    const s = await setup();
    const staff = { Authorization: `Bearer ${await tokenFor("staff", s.shop)}` };
    const quote = async (id: string) => {
      const res = await dispatch("GET", `/booking/shops/${s.shop}/sales/booking-quote/${id}`, { headers: staff });
      return { status: res.status, body: await res.json() };
    };

    const waiting = await booking(s);
    const qr = await sale(s, waiting, "pending", "stripe");
    expect(await quote(waiting)).toEqual({
      status: 409,
      body: { success: false, error: ALREADY_PAID_MESSAGE, pending_sale_id: qr },
    });

    // A paid QR sale, a pending sale of another tender and a completed cash
    // sale hold the booking too, but there is nothing for staff to cancel.
    for (const [status, tender] of [
      ["completed", "stripe"],
      ["pending", "cash"],
      ["completed", "cash"],
      ["disputed", "stripe"],
    ]) {
      const id = await booking(s);
      await sale(s, id, status!, tender);
      expect(await quote(id), `${status} ${tender}`).toEqual({
        status: 409,
        body: { success: false, error: ALREADY_PAID_MESSAGE },
      });
    }
  });

  it("carries a refusal's status and message", async () => {
    const s = await setup();
    const id = await booking(s, { status: "cancelled", deposit: "none" });
    const res = await dispatch("GET", `/booking/shops/${s.shop}/sales/booking-quote/${id}`, {
      headers: { Authorization: `Bearer ${await tokenFor("staff", s.shop)}` },
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ success: false, error: NOT_OPEN_MESSAGE });
  });
});
