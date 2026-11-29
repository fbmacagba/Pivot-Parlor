/** The refund panel's figures match what the server will refund: a booking
 *  sale's deposit lines, its till-limited refundable amount, and the nothing-left state. */
import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import type { SaleDetail } from "~/lib/salesRefunds";

vi.mock("react-router", async () => {
  const react = await import("react");
  return {
    Link: (props: Record<string, unknown>) => react.createElement("a", { href: String(props.to) }, props.children as never),
    useFetcher: () => ({ state: "idle", data: undefined, formData: undefined, submit: () => undefined }),
  };
});

const { RefundPanel } = await import("./RefundPanel");

const SENTENCE = "The deposit is not refunded from here. Refunds are limited to what was paid at the till.";

function sale(over: Partial<SaleDetail> = {}): SaleDetail {
  return {
    id: "s1",
    booking_id: "b1",
    customer_name: "Sam",
    subtotal_pence: 3500,
    discount_pence: 0,
    tip_pence: 0,
    total_pence: 3500,
    deposit_credit_pence: 1250,
    deposit_note: "credited",
    refund_limits: { services_pence: 1250, retail_pence: 1000, total_pence: 2250 },
    tender_type: "cash",
    status: "completed",
    created_at: "2099-12-02 10:00:00",
    refunded_pence: 0,
    items: [
      { id: "svc", item_type: "service", name: "Haircut", quantity: 1, returned_quantity: 0, unit_price_pence: 2500, line_total_pence: 2500 },
      { id: "prod", item_type: "product", name: "Wax", quantity: 1, returned_quantity: 0, unit_price_pence: 1000, line_total_pence: 1000 },
    ],
    returns: [],
    ...over,
  } as SaleDetail;
}

function render(detail: SaleDetail): string {
  // React separates adjacent text nodes with comment markers; the page does not show them.
  return renderToString(
    createElement(RefundPanel, { shopId: null, detail, closeHref: "/admin/sales", reviewHref: null, requestPending: false })
  ).replace(/<!-- -->/g, "");
}

describe("RefundPanel", () => {
  it("shows a credited booking sale's deposit, till amount and limited refundable figure", () => {
    const html = render(sale());
    expect(html).toContain("Deposit already paid");
    expect(html).toContain("-£12.50");
    expect(html).toContain("Paid at the till");
    expect(html).toContain("£22.50");
    expect(html).toContain("£22.50 refundable");
    expect(html).toContain(SENTENCE);
  });

  it("bounds the refundable figure to the whole room left on the sale", () => {
    const html = render(sale({ refund_limits: { services_pence: 1250, retail_pence: 1000, total_pence: 1500 } }));
    expect(html).toContain("£15.00 refundable");
  });

  it("puts the deposit sentence outside the definition list", () => {
    const html = render(sale());
    expect(html.indexOf(SENTENCE)).toBeGreaterThan(html.indexOf("</dl>"));
  });

  it("says when the deposit was refunded or disputed", () => {
    expect(render(sale({ deposit_note: "refunded" }))).toContain("Deposit refunded");
    expect(render(sale({ deposit_note: "disputed" }))).toContain("Deposit disputed");
  });

  it("shows no deposit copy on a counter sale and keeps its refundable figure", () => {
    const html = render(sale({ deposit_credit_pence: 0, deposit_note: "none", refund_limits: null }));
    expect(html).not.toContain("Deposit");
    expect(html).not.toContain("Paid at the till");
    expect(html).not.toContain(SENTENCE);
    expect(html).toContain("£35.00 refundable");
  });

  it("shows the nothing-left state when the limits are spent", () => {
    const html = render(sale({ refund_limits: { services_pence: 0, retail_pence: 0, total_pence: 0 } }));
    expect(html).toContain("This sale is fully refunded.");
    expect(html).toContain("£0.00 refundable");
  });
});
