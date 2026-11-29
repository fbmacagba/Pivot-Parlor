// Resend email service — booking confirmation, and the review request after
// Take payment completes a booking.
// Moved from apps/worker/src/services/email.ts in WS-1: the booking worker
// owns the booking lifecycle, so it sends the confirmation. Reminder and EOD
// emails stay with the main worker (its queue consumer and crons); its review
// request ("Mark as completed") is the twin of the one here.
// Template building blocks live in @repo/utils (emailTemplate.ts) so both
// workers render identically.

import {
  formatPence,
  formatEmailDate,
  formatEmailTime,
  emailBaseLayout,
  emailHeader,
  emailBodySection,
  emailHighlight,
  emailDetailRows,
  emailNote,
  emailButton,
  googleMapsUrl,
} from "@repo/utils";

const RESEND_API = "https://api.resend.com/emails";
const FROM = "Pivot Parlor <bookings@pivotparlor.com>";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BookingEmailData {
  customer_name: string;
  customer_email: string;
  service_name: string;
  staff_name: string;
  shop_name: string;
  shop_slug: string;
  booking_date: string; // "YYYY-MM-DD" (shop-local)
  start_time: string; // ISO string (UTC instant)
  timezone: string; // shop IANA timezone (shops.timezone)
  duration_min: number;
  amount_pence: number; // integer pence (WS-4)
  booking_id: string;
  /** Physical address (shop_settings.address); links to Google Maps when set. */
  shop_address?: string | null;
  /** The shop's email (shops.owner_email): a customer's reply goes there. */
  shop_email?: string | null;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** "HTTP <status>", plus Resend's error code (e.g. invalid_api_key) when the
 *  body names one. Resend's message can echo the recipient, so only a plain
 *  identifier code is kept. */
function resendFailure(status: number, body: string): string {
  let code: unknown;
  try {
    code = (JSON.parse(body) as { name?: unknown }).name;
  } catch {
    code = undefined;
  }
  return typeof code === "string" && /^[a-z_]{1,64}$/i.test(code) ? `HTTP ${status} (${code})` : `HTTP ${status}`;
}

/** `value` when it is one plausible email address, else null (the twin of
 *  apps/worker/src/services/email.ts). A reply-to that Resend might refuse
 *  would cost the whole email, so anything doubtful is left out instead. */
function plausibleReplyTo(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  return v.length <= 254 && /^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]+$/.test(v) ? v : null;
}

async function sendEmail(
  apiKey: string,
  to: string,
  subject: string,
  html: string,
  replyTo?: string | null,
): Promise<void> {
  const res = await fetch(RESEND_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ from: FROM, to, subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });

  if (!res.ok) {
    const err = await res.text().catch(() => res.statusText);
    console.error(`[email] Resend refused the send: ${resendFailure(res.status, err)}`);
    throw new Error(`Resend error ${res.status}: ${err}`);
  }
}

// ─── Email templates ──────────────────────────────────────────────────────────

function confirmationHtml(d: BookingEmailData): string {
  const address = d.shop_address?.trim();
  return emailBaseLayout(
    emailHeader(
      "✅ Booking confirmed",
      `Hi ${d.customer_name}, your appointment is booked.`,
    ) +
      emailBodySection(
        emailHighlight(
          formatEmailDate(d.booking_date),
          `${formatEmailTime(d.start_time, d.timezone)} · ${d.duration_min} min`,
        ) +
          emailDetailRows([
            { label: "Service", value: d.service_name },
            { label: "With", value: d.staff_name },
            { label: "Location", value: d.shop_name },
            // Clickable address: opens the live map (the Maps app on phones)
            // pinned to the shop.
            ...(address
              ? [
                  {
                    label: "Address",
                    value: address,
                    // Address only: prefixing the shop name pins ONLY when
                    // Google knows the business; a bare address always
                    // geocodes to a marker.
                    href: googleMapsUrl(address),
                  },
                ]
              : []),
            {
              label: "Total",
              value: formatPence(d.amount_pence),
              accent: true,
            },
          ]) +
          emailNote(
            "Need to cancel or reschedule? Reply to this email or contact the shop directly.",
          ),
      ),
    d.shop_name,
  );
}

// ─── Public API ───────────────────────────────────────────────────────────────

export async function sendBookingConfirmation(
  apiKey: string,
  data: BookingEmailData,
): Promise<void> {
  await sendEmail(
    apiKey,
    data.customer_email,
    `Booking confirmed: ${data.service_name} at ${data.shop_name}`,
    confirmationHtml(data),
    plausibleReplyTo(data.shop_email),
  );
}

// ─── Review request ───────────────────────────────────────────────────────────

export interface ReviewRequestData {
  customer_name: string;
  customer_email: string;
  service_name: string;
  shop_name: string;
  shop_slug: string;
  booking_id: string;
  /** The shop's email (shops.owner_email): a customer's reply goes there. */
  shop_email?: string | null;
}

/** customer_name comes from the public booking form, so every interpolated
 *  value is escaped (as the API worker's waitlist email does). */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** The twin of reviewRequestHtml in apps/worker/src/services/email.ts (same
 *  wording and link), with its values escaped. */
function reviewRequestHtml(d: ReviewRequestData): string {
  const reviewUrl = `https://pivotparlor.com/${encodeURIComponent(d.shop_slug)}?review=${encodeURIComponent(d.booking_id)}`;
  const shopName = escapeHtml(d.shop_name);
  return emailBaseLayout(
    emailHeader(
      "⭐ How was your visit?",
      `Hi ${escapeHtml(d.customer_name)}, we hope you enjoyed your appointment.`,
    ) +
      emailBodySection(
        `<p style="font-size:14px;line-height:1.6;color:#b3bac4;margin:0 0 20px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Arial,sans-serif;">
        You recently had <strong style="color:#ffffff;">${escapeHtml(d.service_name)}</strong> at
        <strong style="color:#ffffff;">${shopName}</strong>. We'd love to hear how it went.
      </p>` +
          emailButton(reviewUrl, "Leave a review →") +
          emailNote(
            "Takes less than a minute. Your feedback helps the shop improve.",
          ),
      ),
    shopName,
  );
}

export async function sendReviewRequestEmail(
  apiKey: string,
  data: ReviewRequestData,
): Promise<void> {
  await sendEmail(
    apiKey,
    data.customer_email,
    `How was your visit to ${data.shop_name}?`,
    reviewRequestHtml(data),
    plausibleReplyTo(data.shop_email),
  );
}
