import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

// Only the router's screen parts are stubbed: Form and Link render their children.
vi.mock("react-router", async (importOriginal) => {
  const passthrough = ({ children }: { children?: ReactNode }) => createElement("div", null, children);
  return {
    ...(await importOriginal<typeof import("react-router")>()),
    Form: passthrough,
    Link: ({ children, to }: { children?: ReactNode; to: string }) => createElement("a", { href: to }, children),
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
};

function render(over: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    createElement(PosScreen, {
      role: "admin",
      shopId: null,
      services: [],
      products: [],
      staff: [],
      canVoid: true,
      developerNeedsShop: false,
      actionData: undefined,
      ...over,
    }),
  );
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

  it("shows a refused quote as an alert above an ordinary till", () => {
    const html = render({ bookingError: "This booking has already been paid." });
    expect(html).toContain('role="alert"');
    expect(html).toContain("This booking has already been paid.");
    expect(html).toContain("Total to collect");
  });
});
