import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useFetcher: () => ({ state: "idle", data: undefined, formData: undefined, submit: () => undefined }),
}));

import { BookingActions } from "./BookingActions";

const booking = (status: string) => ({
  id: "bk-1",
  booking_date: "2026-12-01",
  status,
  customer_name: "Sam Carter",
  service_name: "Skin Fade",
});

function render(status: string, show: "all" | "next" = "all"): string {
  const el: ReactNode = createElement(
    MemoryRouter,
    null,
    createElement(BookingActions, { booking: booking(status), today: "2026-12-01", show }),
  );
  return renderToStaticMarkup(el);
}

const NOTE = "This only changes the booking&#x27;s status. No payment is recorded.";

describe("BookingActions on the booking page", () => {
  it.each(["confirmed", "in_progress"])("offers Take payment for a %s booking", (status) => {
    const html = render(status);
    expect(html).toContain("Take payment");
    expect(html).toContain('href="/staff/pos?booking=bk-1"');
  });

  it("does not offer Take payment for a pending booking, which can still be completed", () => {
    const html = render("pending");
    expect(html).not.toContain("Take payment</a>");
    expect(html).toContain("Complete");
  });

  it("shows the no-payment note under Complete", () => {
    const html = render("in_progress");
    expect(html).toContain(NOTE);
    expect(html).toContain("use Take payment.");
  });

  it("shows neither for a completed booking", () => {
    const html = render("completed");
    expect(html).not.toContain("Take payment");
    expect(html).not.toContain(NOTE);
  });

  it("leaves a list row's single next action alone", () => {
    const html = render("confirmed", "next");
    expect(html).not.toContain("Take payment");
    expect(html).not.toContain(NOTE);
  });
});
