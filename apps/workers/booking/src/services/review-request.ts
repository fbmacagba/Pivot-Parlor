/**
 * The customer's review-request email once Take payment completes their
 * booking. Same rule as "Mark as completed" in the API worker
 * (apps/worker/src/routes/bookings.ts): skipped when there is no Resend key or
 * the shop switched review requests off (shop_settings.review_request_email
 * = 0; a shop with no settings row still sends), and only for a booking whose
 * shop and service exist. Fire-and-forget: failures are reported, never
 * thrown, because the sale already stands.
 */
import type { Env } from "../types.js";
import { sendReviewRequestEmail } from "./email.js";
import { reportError } from "./report-error.js";

interface ReviewRow {
  customer_name: string;
  customer_email: string;
  service_name: string;
  shop_name: string;
  shop_slug: string;
  owner_email: string | null;
  review_request_email: number | null;
}

export async function sendReviewRequest(env: Env, shopId: string, bookingId: string): Promise<void> {
  try {
    if (!env.RESEND_API_KEY) return;
    const row = await env.DB.prepare(
      `SELECT b.customer_name, b.customer_email, sv.name AS service_name, sh.name AS shop_name,
              sh.slug AS shop_slug, sh.owner_email, ss.review_request_email
       FROM bookings b
       JOIN shops sh ON sh.id = b.shop_id
       JOIN services sv ON sv.id = b.service_id
       LEFT JOIN shop_settings ss ON ss.shop_id = b.shop_id
       WHERE b.id = ? AND b.shop_id = ? LIMIT 1`
    )
      .bind(bookingId, shopId)
      .first<ReviewRow>();
    if (!row || row.review_request_email === 0) return;
    await sendReviewRequestEmail(env.RESEND_API_KEY, {
      customer_name: row.customer_name,
      customer_email: row.customer_email,
      service_name: row.service_name,
      shop_name: row.shop_name,
      shop_slug: row.shop_slug,
      booking_id: bookingId,
      shop_email: row.owner_email,
    });
  } catch (err) {
    // Non-fatal: the sale and the completed booking stand without the email.
    reportError("review_request", err, { shopId, bookingId });
  }
}
