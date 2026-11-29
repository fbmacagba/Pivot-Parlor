import { describe, expect, it } from "vitest";
import { canVoidSale, saleHeading } from "./saleOutcome";

describe("saleHeading", () => {
  it("names each state the after-sale screen can show", () => {
    expect(saleHeading("pending")).toBe("Awaiting payment");
    expect(saleHeading("completed")).toBe("Sale complete");
    expect(saleHeading("voided")).toBe("Sale voided");
    expect(saleHeading("refunded")).toBe("Sale refunded");
  });

  it("does not call a disputed card payment unpaid", () => {
    expect(saleHeading("disputed")).toBe("Payment disputed");
  });
});

describe("canVoidSale", () => {
  it("allows a sale whose money never moved", () => {
    expect(canVoidSale("pending", "stripe")).toBe(true);
    expect(canVoidSale("pending", "cash")).toBe(true);
    expect(canVoidSale("completed", "cash")).toBe(true);
    expect(canVoidSale("completed", "card_external")).toBe(true);
  });

  it("refuses a paid card sale and a sale that is already voided", () => {
    expect(canVoidSale("completed", "stripe")).toBe(false);
    expect(canVoidSale("voided", "cash")).toBe(false);
  });

  it("refuses a disputed or refunded sale, as the server does", () => {
    expect(canVoidSale("disputed", "stripe")).toBe(false);
    expect(canVoidSale("refunded", "stripe")).toBe(false);
    expect(canVoidSale("refunded", "cash")).toBe(false);
  });
});
