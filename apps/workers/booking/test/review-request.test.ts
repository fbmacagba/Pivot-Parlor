/**
 * The customer's review-request email after Take payment completes their
 * booking. Same rule as "Mark as completed" in the API worker
 * (apps/worker/src/routes/bookings.ts): sent unless the shop switched review
 * requests off, and only when a Resend key is set. It never throws.
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import { sendReviewRequest } from "../src/services/review-request";
import { seedService, seedShop, seedStaff, slugFor, tokenFor } from "./helpers";

type Sent = { to?: unknown; subject?: string; reply_to?: unknown; html?: string };

afterEach(() => {
  vi.restoreAllMocks();
});

const SHOP_NAME = "Review Test Barbers";
const withKey = { ...env, RESEND_API_KEY: "test-resend-key", QUEUE: undefined };

/** Every email the code under test sends, answered with `status`. */
function captureEmails(status = 200): Sent[] {
  const sent: Sent[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === "https://api.resend.com/emails") sent.push(JSON.parse(String(init?.body ?? "{}")) as Sent);
    return status === 200 ? Response.json({ id: "sent-in-test" }) : new Response("resend down", { status });
  });
  return sent;
}

interface Seed {
  shop: string;
  staff: string;
  service: string;
}

async function setup(): Promise<Seed> {
  const shop = await seedShop(SHOP_NAME);
  return { shop, staff: await seedStaff(shop), service: await seedService(shop) };
}

let slot = 0;

async function booking(s: Seed, customerName = "Sam Carter", customerEmail = "sam@test.local"): Promise<string> {
  const id = crypto.randomUUID();
  const hour = String(9 + (slot++ % 10)).padStart(2, "0");
  await env.DB.prepare(
    `INSERT INTO bookings (id, shop_id, staff_id, service_id, customer_name, customer_email,
       booking_date, start_time, end_time, status, amount_pence)
     VALUES (?, ?, ?, ?, ?, ?, '2099-12-02', ?, ?, 'confirmed', 2500)`
  )
    .bind(id, s.shop, s.staff, s.service, customerName, customerEmail, `${hour}:00`, `${hour}:30`)
    .run();
  return id;
}

async function ownerEmail(shop: string): Promise<string> {
  const row = await env.DB.prepare("SELECT owner_email FROM shops WHERE id = ?").bind(shop).first<{ owner_email: string }>();
  return row!.owner_email;
}

describe("sendReviewRequest", () => {
  it("emails the customer a link to review their visit, replying to the shop", async () => {
    const s = await setup();
    const id = await booking(s);
    const sent = captureEmails();
    await sendReviewRequest(withKey as never, s.shop, id);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("sam@test.local");
    expect(sent[0]!.subject).toBe(`How was your visit to ${SHOP_NAME}?`);
    expect(sent[0]!.reply_to).toBe(await ownerEmail(s.shop));
    expect(sent[0]!.html).toContain(`https://pivotparlor.com/${await slugFor(s.shop)}?review=${id}`);
    expect(sent[0]!.html).toContain("Hi Sam Carter,");
    expect(sent[0]!.html).toContain("Cut");
  });

  it("escapes what the customer typed into the booking form", async () => {
    const s = await setup();
    const id = await booking(s, `<a href="https://evil.test">Sam</a>`);
    const sent = captureEmails();
    await sendReviewRequest(withKey as never, s.shop, id);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.html).not.toContain(`<a href="https://evil.test">`);
    expect(sent[0]!.html).toContain("&lt;a href=&quot;https://evil.test&quot;&gt;Sam&lt;/a&gt;");
  });

  it("sends nothing when the shop switched review requests off", async () => {
    const s = await setup();
    await env.DB.prepare("INSERT INTO shop_settings (shop_id, review_request_email) VALUES (?, 0)").bind(s.shop).run();
    const id = await booking(s);
    const sent = captureEmails();
    await sendReviewRequest(withKey as never, s.shop, id);
    expect(sent).toEqual([]);
  });

  it("still sends for a shop with no settings row (control)", async () => {
    const s = await setup();
    const id = await booking(s);
    const sent = captureEmails();
    await sendReviewRequest(withKey as never, s.shop, id);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing without a Resend key", async () => {
    const s = await setup();
    const id = await booking(s);
    const sent = captureEmails();
    await sendReviewRequest({ ...env, RESEND_API_KEY: undefined } as never, s.shop, id);
    expect(sent).toEqual([]);
  });

  it("sends nothing for a booking of another shop", async () => {
    const s = await setup();
    const other = await setup();
    const id = await booking(other);
    const sent = captureEmails();
    await sendReviewRequest(withKey as never, s.shop, id);
    expect(sent).toEqual([]);
  });

  it("skips a walk-in's placeholder address without reporting an error", async () => {
    const s = await setup();
    const id = await booking(s, "Walk-in", `walkin+${crypto.randomUUID().slice(0, 8)}@pivotparlor.invalid`);
    const sent = captureEmails();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await sendReviewRequest(withKey as never, s.shop, id);
    expect(sent).toEqual([]);
    expect(logged).not.toHaveBeenCalled();
  });

  it("reports a Resend failure and never throws", async () => {
    const s = await setup();
    const id = await booking(s);
    const sent = captureEmails(500);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(sendReviewRequest(withKey as never, s.shop, id)).resolves.toBeUndefined();
    expect(sent).toHaveLength(1);
    const reports = logged.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { scope?: string; bookingId?: string });
    expect(reports).toContainEqual(expect.objectContaining({ scope: "review_request", bookingId: id }));
  });
});

describe("Take payment sends the review request", () => {
  async function take(s: Seed, body: Record<string, unknown>): Promise<Response> {
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(`https://booking.test/booking/shops/${s.shop}/sales`, {
        method: "POST",
        headers: { Authorization: `Bearer ${await tokenFor("staff", s.shop)}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }) as never,
      withKey as never,
      ctx as never
    );
    await waitOnExecutionContext(ctx);
    return res as unknown as Response;
  }

  it("once the booking sale completes, and not for a refused one or a counter sale", async () => {
    const s = await setup();
    const id = await booking(s);
    const sent = captureEmails();

    const refused = await take(s, { tender: "cash", booking_id: id, discount_pence: 99999 });
    expect(refused.status).toBe(400);
    expect(sent).toEqual([]);

    const counter = await take(s, { tender: "cash", items: [{ type: "service", serviceId: s.service }] });
    expect(counter.status).toBe(200);
    expect(sent).toEqual([]);

    const res = await take(s, { tender: "cash", booking_id: id });
    expect(res.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toBe("sam@test.local");
    expect(sent[0]!.html).toContain(`?review=${id}`);
  });
});
