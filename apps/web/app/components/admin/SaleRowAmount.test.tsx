import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { SaleRowAmount } from "./SaleRowAmount";

describe("SaleRowAmount", () => {
  it("shows the till amount and the deposit for a booking sale", () => {
    const html = renderToString(createElement(SaleRowAmount, { total_pence: 2500, deposit_credit_pence: 1250 })).replace(/<!-- -->/g, "");
    expect(html).toContain("£12.50");
    expect(html).not.toContain("£25.00");
    expect(html).toContain("plus £12.50 deposit");
  });

  it("leaves a counter sale as it was", () => {
    const html = renderToString(createElement(SaleRowAmount, { total_pence: 1000, deposit_credit_pence: 0 }));
    expect(html).toContain("£10.00");
    expect(html).not.toContain("deposit");
    expect(renderToString(createElement(SaleRowAmount, { total_pence: 1000 }))).not.toContain("deposit");
  });
});
