import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { TakePaymentButton } from "./TakePaymentButton";

function render(props: { status: string; area: "admin" | "staff"; shopId?: string | null }, at = "/") {
  return renderToStaticMarkup(
    createElement(
      MemoryRouter,
      { initialEntries: [at] },
      createElement(TakePaymentButton, { bookingId: "bk-1", ...props }),
    ),
  );
}

describe("TakePaymentButton", () => {
  it.each(["confirmed", "in_progress"])("links to the till for a %s booking", (status) => {
    const html = render({ status, area: "admin" });
    expect(html).toContain("Take payment");
    expect(html).toContain('href="/admin/pos?booking=bk-1"');
  });

  it.each(["pending", "cancelled", "completed", "no_show"])("is absent for a %s booking", (status) => {
    expect(render({ status, area: "admin" })).toBe("");
    expect(render({ status, area: "staff" })).toBe("");
  });

  it("keeps a developer's shop on the admin link", () => {
    const html = render({ status: "confirmed", area: "admin", shopId: "shop_9" });
    expect(html).toContain('href="/admin/pos?booking=bk-1&amp;shopId=shop_9"');
  });

  it("links to the staff till", () => {
    expect(render({ status: "in_progress", area: "staff" })).toContain('href="/staff/pos?booking=bk-1"');
  });

  it("carries a developer's shop and staff member on the staff link", () => {
    const html = render({ status: "in_progress", area: "staff" }, "/staff/bookings/bk-1?shopId=shop_9&staffId=st_2");
    expect(html).toContain('href="/staff/pos?booking=bk-1&amp;shopId=shop_9&amp;staffId=st_2"');
  });
});
