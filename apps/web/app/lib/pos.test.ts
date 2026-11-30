import { afterEach, describe, expect, it, vi } from "vitest";
import { posAction, posLoader } from "~/lib/pos";
import { asResponse } from "~/lib/testing/asResponse";

const QUOTE = {
  booking_id: "b-1",
  status: "confirmed",
  customer_name: "Sam Carter",
  booking_date: "2026-12-02",
  start_time: "10:00",
  staff_id: "st-other",
  service_id: "svc-1",
  service_name: "Skin Fade",
  base_price_pence: 2500,
  deposit_credit_pence: 1250,
  deposit_note: "credited",
  commission_bearer: "shop",
  commission_rate: 0.1,
  retail_commission_rate: 0.2,
};

interface Seen {
  path: string;
  method: string;
  body: Record<string, unknown> | null;
}
let seen: Seen[] = [];

type Handler = (url: URL, init?: RequestInit) => Response | undefined;

function stubApi(opts: { role?: string; quote?: { status: number; body: unknown }; sale?: Handler } = {}): void {
  seen = [];
  const role = opts.role ?? "admin";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/auth/me") {
        return Response.json({ success: true, data: { id: "u-1", role, shop_id: role === "developer" ? null : "shop-1" } });
      }
      seen.push({
        path: `${url.pathname}${url.search}`,
        method: init?.method ?? "GET",
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
      });
      if (url.pathname.includes("/sales/booking-quote/")) {
        const q = opts.quote ?? { status: 200, body: { success: true, data: QUOTE } };
        return Response.json(q.body, { status: q.status });
      }
      if (url.pathname.endsWith("/sales") && init?.method === "POST") {
        return opts.sale?.(url, init) ?? Response.json({ success: true, sale: { id: "sale-1", status: "completed" } });
      }
      return Response.json({ success: true, data: [] });
    }),
  );
}

const ctx = { env: { API_URL: "https://api.test" } };
const cookie = { Cookie: "pp_session=tok.abc.123" };

async function load(path: string, role: "admin" | "staff" = "admin") {
  const res = asResponse(
    await posLoader(
      { request: new Request(`https://pivotparlor.com${path}`, { headers: cookie }), params: {}, context: ctx } as never,
      role,
    ),
  );
  return (await res.json()) as Record<string, unknown>;
}

async function act(fields: Record<string, string>, path = "/admin/pos") {
  const res = asResponse(
    await posAction(
      {
        request: new Request(`https://pivotparlor.com${path}`, {
          method: "POST",
          headers: cookie,
          body: new URLSearchParams(fields),
        }),
        params: {},
        context: ctx,
      } as never,
      "admin",
    ),
  );
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

afterEach(() => vi.unstubAllGlobals());

describe("posLoader in booking mode", () => {
  it("loads the quote for ?booking= and returns it", async () => {
    stubApi();
    const data = await load("/admin/pos?booking=b-1");
    expect(seen.map((s) => s.path)).toContain("/api/shops/shop-1/sales/booking-quote/b-1");
    expect(data.booking).toEqual(QUOTE);
    expect(data.bookingError).toBeNull();
  });

  it("keeps the booking's own staff member for a staff till", async () => {
    stubApi({ role: "staff" });
    const data = await load("/staff/pos?booking=b-1", "staff");
    expect((data.booking as { staff_id: string }).staff_id).toBe("st-other");
  });

  it("returns the refusal text and no booking when the quote fails", async () => {
    stubApi({ quote: { status: 409, body: { success: false, error: "This booking has already been paid." } } });
    const data = await load("/admin/pos?booking=b-1");
    expect(data.booking).toBeNull();
    expect(data.bookingError).toBe("This booking has already been paid.");
    // The screen still needs the id to offer the way back to the booking.
    expect(data.bookingId).toBe("b-1");
  });

  it("names the unpaid QR sale holding the booking, so the till can offer to cancel it", async () => {
    stubApi({
      role: "staff",
      quote: {
        status: 409,
        body: { success: false, error: "A payment for this booking is already recorded or in progress.", pending_sale_id: "sale-9" },
      },
    });
    const data = await load("/staff/pos?booking=b-1", "staff");
    expect(data.booking).toBeNull();
    expect(data.bookingError).toBe("A payment for this booking is already recorded or in progress.");
    expect(data.pendingSaleId).toBe("sale-9");
  });

  it("names no sale for any other refusal", async () => {
    stubApi({ quote: { status: 409, body: { success: false, error: "This booking has already been paid." } } });
    expect((await load("/admin/pos?booking=b-1")).pendingSaleId).toBeNull();
    stubApi();
    expect((await load("/admin/pos?booking=b-1")).pendingSaleId).toBeNull();
  });

  it("gives a plain message when the quote cannot be reached", async () => {
    stubApi({ quote: { status: 502, body: "bad gateway" } });
    const data = await load("/admin/pos?booking=b-1");
    expect(data.booking).toBeNull();
    expect(data.bookingError).toBe("The booking could not be loaded. Check your connection and try again.");
  });

  it("asks for no quote on a counter sale", async () => {
    stubApi();
    const data = await load("/admin/pos");
    expect(seen.some((s) => s.path.includes("booking-quote"))).toBe(false);
    expect(data.booking).toBeNull();
    expect(data.bookingError).toBeNull();
    expect(data.bookingId).toBeNull();
  });

  it("carries a developer's shopId into the quote call", async () => {
    stubApi({ role: "developer" });
    const data = await load("/admin/pos?shopId=shop-9&booking=b-1");
    expect(seen.map((s) => s.path)).toContain("/api/shops/shop-9/sales/booking-quote/b-1");
    expect(data.shopId).toBe("shop-9");
  });
});

describe("posAction in booking mode", () => {
  it("sends booking_id and accepts a cart with no extras", async () => {
    stubApi();
    const r = await act({ intent: "sale", cart: "[]", tender: "cash", booking_id: "b-1" });
    expect(r.status).toBe(200);
    const post = seen.find((s) => s.method === "POST");
    expect(post?.path).toBe("/api/shops/shop-1/sales");
    expect(post?.body).toMatchObject({ booking_id: "b-1", items: [], tender: "cash" });
  });

  it("still refuses an empty cart on a counter sale, and sends no booking_id", async () => {
    stubApi();
    const empty = await act({ intent: "sale", cart: "[]", tender: "cash" });
    expect(empty.status).toBe(400);
    expect(empty.body.error).toBe("The cart is empty.");
    const ok = await act({
      intent: "sale",
      cart: JSON.stringify([{ type: "service", serviceId: "s", quantity: 1 }]),
      tender: "cash",
      booking_id: "  ",
    });
    expect(ok.status).toBe(200);
    expect(seen.find((s) => s.method === "POST")?.body).not.toHaveProperty("booking_id");
  });

  it("carries a developer's shopId", async () => {
    stubApi({ role: "developer" });
    await act({ intent: "sale", cart: "[]", tender: "cash", booking_id: "b-1", shopId: "shop-9" });
    expect(seen.find((s) => s.method === "POST")?.path).toBe("/api/shops/shop-9/sales");
  });

  it("shows the server's refusal as it comes", async () => {
    stubApi({
      sale: () =>
        Response.json({ success: false, error: "This booking has already been paid." }, { status: 409 }),
    });
    const r = await act({ intent: "sale", cart: "[]", tender: "cash", booking_id: "b-1" });
    expect(r.body).toEqual({ error: "This booking has already been paid." });
  });
});
