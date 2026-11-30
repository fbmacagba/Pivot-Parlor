import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Only the router's screen parts are stubbed: Form and Link render their children.
vi.mock("react-router", async (importOriginal) => {
  const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ...(await importOriginal<typeof import("react-router")>()),
    Form: passthrough,
    Link: ({ children, to, onClick }: { children?: ReactNode; to: string; onClick?: () => void }) =>
      createElement("a", { href: to, onClick }, children),
    useFetcher: () => ({ state: "idle", data: undefined, load: () => undefined }),
    useNavigate: () => () => undefined,
    useNavigation: () => ({ state: "idle", formData: undefined }),
    useSubmit: () => () => undefined,
  };
});

import type { PosBooking } from "~/lib/pos";
import { PosScreen } from "./PosScreen";

const booking: PosBooking = {
  booking_id: "b-1",
  customer_name: "Sam Carter",
  booking_date: "2026-12-02",
  start_time: "10:00",
  staff_id: "st-1",
  service_id: "svc-1",
  service_name: "Skin Fade",
  base_price_pence: 2500,
  deposit_credit_pence: 1250,
  deposit_note: "credited",
  commission_bearer: "shop",
  commission_rate: 0.1,
  retail_commission_rate: 0.2,
};

const props = (over: Record<string, unknown> = {}) => ({
  role: "admin" as const,
  shopId: null,
  services: [],
  products: [],
  staff: [],
  canVoid: true,
  developerNeedsShop: false,
  actionData: undefined,
  ...over,
});

function render(over: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(createElement(PosScreen, props(over) as never));
}

describe("PosScreen in booking mode", () => {
  it("shows the header, the fixed booked line, the deposit and what is due", () => {
    const html = render({ booking });
    expect(html).toContain("Taking payment for: Sam Carter, Wed 2 Dec, 10:00");
    expect(html).toContain("Leave booking");
    expect(html).toContain('href="/admin/pos"');
    expect(html).toContain("Skin Fade (booked)");
    expect(html).toContain("Deposit already paid");
    expect(html).toContain("To pay now");
    expect(html).toContain("£12.50");
    expect(html).toContain("Stripe QR");
    expect(html).toContain('name="booking_id"');
    expect(html).not.toContain("Remove Skin Fade");
  });

  it("counts the booked service in the Subtotal row", () => {
    // Seen on staging: Subtotal £0.00 above "Deposit already paid" and
    // "To pay now", because the row summed only the extras in the cart.
    const html = render({ booking });
    expect(html).toMatch(/Subtotal<\/dt><dd[^>]*>£25\.00</);
    expect(html).not.toMatch(/Subtotal<\/dt><dd[^>]*>£0\.00</);
  });

  it("offers one Complete booking button when the deposit covers everything", () => {
    const html = render({ booking: { ...booking, deposit_credit_pence: 2500 } });
    expect(html).toContain("Complete booking");
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("Card (own machine)");
    expect(html).toContain('name="tender" value="cash"');
  });

  it("leaves the counter till as it was", () => {
    const html = render();
    expect(html).not.toContain("Taking payment for");
    expect(html).not.toContain("booking_id");
    expect(html).toContain("Total to collect");
    expect(html).toContain("Stripe QR");
  });

  it("hides the service fee footnote in booking mode and keeps it on a counter sale", () => {
    const footnote = "If your shop passes the service fee to customers";
    expect(render({ booking })).not.toContain(footnote);
    expect(render()).toContain(footnote);
  });

  it("shows a refused quote as an alert with the way back, not a till", () => {
    const html = render({ bookingError: "This booking has already been paid.", bookingId: "b-1" });
    expect(html).toContain('role="alert"');
    expect(html).toContain("This booking has already been paid.");
    expect(html).toContain("Back to the booking");
    expect(html).not.toContain("Total to collect");
  });

  it("shows a customer-bears shop's service fee as due when the deposit covers the booked price", () => {
    const html = render({
      booking: { ...booking, commission_bearer: "customer", deposit_credit_pence: 2500 },
    });
    expect(html).toContain("Service fee");
    expect(html).toContain("£2.50");
    expect(html).not.toContain("Complete booking");
    expect(html).toContain("Card (own machine)");
    expect(html).toContain("Complete sale");
  });

  it("shows the Back to the booking link beside an error", () => {
    const html = render({
      booking,
      bookingId: "b-1",
      actionData: { error: "This booking has already been paid." },
    });
    expect(html).toContain("This booking has already been paid.");
    expect(html).toContain("Back to the booking");
  });

  it("with a refused quote and a sale error: both messages, the way back, and no cart or pay button", () => {
    const html = render({
      booking: null,
      bookingId: "b-1",
      bookingError: "This booking has already been paid.",
      actionData: { error: "Something else went wrong." },
    });
    expect(html).toContain("This booking has already been paid.");
    expect(html).toContain("Something else went wrong.");
    expect(html).toContain("Back to the booking");
    expect(html).toContain("Open the till without this booking");
    expect(html).not.toContain("Complete sale");
    expect(html).not.toContain("Create payment QR");
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("Total to collect");
  });

  it("renders no cart or pay controls while the quote is refused", () => {
    const html = render({ booking: null, bookingId: "b-1", bookingError: "This booking has already been paid." });
    expect(html).not.toContain("Complete sale");
    expect(html).not.toContain("aria-pressed");
    expect(html).not.toContain("Total to collect");
    expect(html).not.toContain('id="pp-pos-cart"');
  });

  it("Leave booking empties the cart, discount and tip", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const service = { id: "s-1", name: "Beard Trim", price_pence: 1500, category: "Barbering" };
    const el = document.createElement("div");
    const root = createRoot(el);
    const screen = (b: PosBooking | null) => createElement(PosScreen, props({ booking: b, services: [service] }) as never);

    await act(async () => root.render(screen(booking)));
    await act(async () => {
      el.querySelector<HTMLButtonElement>('button[aria-label="Add Beard Trim"]')?.click();
    });
    expect(el.textContent).toContain("Beard Trim");
    expect(el.textContent).toContain("1 in cart");

    const leave = Array.from(el.querySelectorAll("a")).find((a) => a.textContent === "Leave booking");
    await act(async () => leave?.click());
    await act(async () => root.render(screen(null)));
    expect(el.textContent).toContain("Tap a service or product to add it.");
    expect(el.textContent).not.toContain("1 in cart");
    await act(async () => root.unmount());
  });

  describe("the blocked till while an unpaid QR payment holds the booking", () => {
    const blocked = (over: Record<string, unknown> = {}) =>
      render({
        booking: null,
        bookingId: "b-1",
        bookingError: "A payment for this booking is already recorded or in progress.",
        ...over,
      });

    it("offers staff and the owner to cancel the unpaid QR payment", () => {
      for (const role of ["admin", "staff"] as const) {
        const html = blocked({ role, canVoid: role === "admin", pendingSaleId: "sale-9" });
        expect(html, role).toContain("A QR payment for this booking is still waiting.");
        expect(html, role).toContain("Cancel the unpaid QR payment");
        expect(html, role).toContain('name="intent" value="void"');
        expect(html, role).toContain('name="saleId" value="sale-9"');
      }
    });

    it("offers nothing to cancel when no QR payment is waiting", () => {
      const html = blocked();
      expect(html).not.toContain("still waiting");
      expect(html).not.toContain("Cancel the unpaid QR payment");
      expect(html).not.toContain('value="void"');
    });
  });

  describe("the after-sale panel for a waiting QR payment", () => {
    const waiting = (bookingId: string | null) => ({
      ok: true,
      sale: {
        id: "sale-1",
        status: "pending",
        booking_id: bookingId,
        subtotal_pence: 2500,
        discount_pence: 0,
        tip_pence: 0,
        commission_pence: 0,
        total_pence: 2500,
        ...(bookingId ? { deposit_credit_pence: 1250, due_now_pence: 1250 } : {}),
        tender_type: "stripe",
        payment_url: "https://checkout.stripe.test/c/pay/cs_1",
      },
    });

    it("lets staff void an unpaid booking QR sale, but not a counter one", () => {
      const staff = { role: "staff", canVoid: false };
      expect(render({ ...staff, booking, actionData: waiting("b-1") })).toContain("Void sale");
      expect(render({ ...staff, actionData: waiting(null) })).not.toContain("Void sale");
      // The owner voids either, as before.
      expect(render({ actionData: waiting(null) })).toContain("Void sale");
    });

    /** Opens "Leave this payment waiting?" and returns what it says. */
    async function leaveDialogText(over: Record<string, unknown>): Promise<string> {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const el = document.createElement("div");
      document.body.appendChild(el);
      const root = createRoot(el);
      await act(async () => root.render(createElement(PosScreen, props(over) as never)));
      const newSale = Array.from(el.querySelectorAll("button")).find((b) => b.textContent === "New sale");
      await act(async () => newSale?.click());
      const text = document.body.textContent ?? "";
      await act(async () => root.unmount());
      el.remove();
      return text;
    }

    it("names what the customer has not paid: the balance on a booking, the total on a counter sale", async () => {
      const booked = await leaveDialogText({ booking, actionData: waiting("b-1") });
      expect(booked).toContain("Leave this payment waiting?");
      expect(booked).toContain("The customer has not paid the £12.50 yet.");
      const counter = await leaveDialogText({ actionData: waiting(null) });
      expect(counter).toContain("The customer has not paid the £25.00 yet.");
    });

    it("tells staff they can void a booking QR themselves, and to ask the owner for a counter one", async () => {
      const staff = { role: "staff", canVoid: false };
      expect(await leaveDialogText({ ...staff, booking, actionData: waiting("b-1") })).toContain(
        "If they are not going to pay, void the sale first.",
      );
      expect(await leaveDialogText({ ...staff, actionData: waiting(null) })).toContain(
        "If they are not going to pay, ask the shop owner to void the sale.",
      );
    });
  });

  describe("the after-sale panel for a booking sale", () => {
    const afterSale = (status: string, tender = "cash") =>
      render({
        booking,
        actionData: {
          ok: true,
          sale: {
            id: "sale-1",
            status,
            booking_id: "b-1",
            subtotal_pence: 2500,
            discount_pence: 0,
            tip_pence: 0,
            commission_pence: 0,
            total_pence: 2500,
            deposit_credit_pence: 1250,
            due_now_pence: 1250,
            tender_type: tender,
            payment_url: null,
          },
        },
      });

    it("shows Paid now only on a completed sale", () => {
      expect(afterSale("completed")).toContain("Paid now");
      expect(afterSale("voided")).not.toContain("Paid now");
      expect(afterSale("refunded")).not.toContain("Paid now");
    });

    it("says To pay now while a QR payment is awaited", () => {
      const html = afterSale("pending", "stripe");
      expect(html).toContain("To pay now");
      expect(html).not.toContain("Paid now");
    });
  });
});
