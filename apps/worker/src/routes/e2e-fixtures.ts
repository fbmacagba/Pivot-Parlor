/**
 * Test fixtures for the end-to-end suite. Staging only.
 *
 * A card deposit cannot be paid in an automated test: it needs a shop with a
 * connected Stripe account and a customer typing a card into Stripe's own
 * page. This route stands in for that payment. It writes a booking whose
 * deposit reads as paid, with a made-up payment reference that starts
 * `pi_e2e_`. The booking worker, on staging only, treats a refund of such a
 * reference as done without calling Stripe (its lib/e2e.ts).
 *
 * Three locks, all required:
 *  - E2E_FIXTURES is "true" (set in the staging config only, never production)
 *    and the request carries X-E2E-Test-Mock: 1 (lib/e2e.ts);
 *  - the caller is a developer;
 *  - the shop's slug starts with `e2e-`, the shops the test clean-up deletes.
 * Anything else answers 404, as if the route did not exist.
 */
import { Hono } from "hono";
import type { Bindings } from "../bindings.js";
import { getServiceById, getShopById, getStaffById } from "../db/queries.js";
import { e2eMockAllowed } from "../lib/e2e.js";
import { authMiddleware } from "../middleware/auth.js";
import { requireRole } from "../middleware/rbac.js";
import { readJsonObject } from "@repo/utils";

/** Payment references this fixture makes up. The booking worker keys on it. */
export const E2E_DEPOSIT_PREFIX = "pi_e2e_";

const e2eFixtures = new Hono<{ Bindings: Bindings }>();

e2eFixtures.use("*", authMiddleware, requireRole("developer"));

const NOT_FOUND = { success: false, error: "Not found" } as const;

e2eFixtures.post("/paid-deposit-booking", async (c) => {
  if (!e2eMockAllowed(c.env, c.req.header("X-E2E-Test-Mock"))) return c.json(NOT_FOUND, 404);
  const shopId = c.req.param("shopId") ?? "";
  const shop = await getShopById(c.env.DB, shopId);
  if (!shop || !String(shop.slug).startsWith("e2e-")) return c.json(NOT_FOUND, 404);

  const body = await readJsonObject<{ staff_id?: string; service_id?: string; slot?: number; customer_name?: string }>(
    c.req,
  );
  if (!body) return c.json({ success: false, error: "Invalid JSON" }, 400);
  const staff = typeof body.staff_id === "string" ? await getStaffById(c.env.DB, body.staff_id) : null;
  const service = typeof body.service_id === "string" ? await getServiceById(c.env.DB, body.service_id) : null;
  if (!staff || staff.shop_id !== shopId || !service || service.shop_id !== shopId) {
    return c.json({ success: false, error: "staff_id and service_id must belong to this shop" }, 400);
  }
  // Each booking gets its own hour a week from now, so fixtures never overlap.
  const slot = Number.isInteger(body.slot) && body.slot! >= 0 && body.slot! <= 7 ? body.slot! : 0;
  const start = new Date(Date.now() + 7 * 86_400_000);
  start.setUTCHours(9 + slot, 0, 0, 0);
  const end = new Date(start.getTime() + Number(service.duration_min) * 60_000);
  const pricePence = Number(service.price_pence);
  const depositPence = Math.round(pricePence / 2);
  const customerName =
    typeof body.customer_name === "string" && body.customer_name.trim() ? body.customer_name.trim().slice(0, 80) : "E2E Deposit Customer";

  const bookingId = crypto.randomUUID();
  const paymentRef = `${E2E_DEPOSIT_PREFIX}${crypto.randomUUID().replace(/-/g, "")}`;
  const nowIso = new Date().toISOString();
  const db = c.env.DB;
  await db.batch([
    db
      .prepare(
        `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email, customer_phone,
           booking_date, start_time, end_time, status, amount_pence, commission_pence)
         VALUES (?, ?, ?, ?, ?, 'e2e-deposit@example.com', '', ?, ?, ?, 'confirmed', ?, 0)`,
      )
      .bind(
        bookingId,
        shopId,
        staff.id,
        service.id,
        customerName,
        start.toISOString().slice(0, 10),
        start.toISOString(),
        end.toISOString(),
        pricePence,
      ),
    db
      .prepare(
        `INSERT INTO bw_booking_state (booking_id, shop_id, booking_type, deposit_amount_pence,
           deposit_application_fee_pence, deposit_paid_at, stripe_payment_intent_id, updated_at)
         VALUES (?, ?, 'online', ?, 0, ?, ?, ?)`,
      )
      .bind(bookingId, shopId, depositPence, nowIso, paymentRef, nowIso),
    db
      .prepare(
        `INSERT INTO bw_transactions (id, booking_id, shop_id, type, amount_pence, status, stripe_id)
         VALUES (?, ?, ?, 'deposit', ?, 'captured', ?)`,
      )
      .bind(crypto.randomUUID(), bookingId, shopId, depositPence, paymentRef),
  ]);
  return c.json({ success: true, data: { booking_id: bookingId, deposit_pence: depositPence } }, 201);
});

export default e2eFixtures;
