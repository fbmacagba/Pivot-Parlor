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

describe("canVoidSale for a booking sale", () => {
  it("refuses a completed booking sale: it completed the booking, so it is refunded instead", () => {
    expect(canVoidSale("completed", "cash", "b-1")).toBe(false);
    expect(canVoidSale("completed", "card_external", "b-1")).toBe(false);
  });

  it("keeps a pending booking QR sale voidable: that is how staff cancel an unpaid QR", () => {
    expect(canVoidSale("pending", "stripe", "b-1")).toBe(true);
  });

  it("treats a missing or null booking id as a counter sale", () => {
    expect(canVoidSale("completed", "cash", null)).toBe(true);
    expect(canVoidSale("completed", "cash", undefined)).toBe(true);
  });
});

describe("canVoidSale for staff", () => {
  // The server's rule (staffMayVoid in the booking worker): staff cancel only
  // an unpaid QR payment for a booking; every other void is the owner's.
  it("lets staff cancel an unpaid QR payment for a booking", () => {
    expect(canVoidSale("pending", "stripe", "b-1", false)).toBe(true);
  });

  it("leaves every other void to the owner", () => {
    expect(canVoidSale("pending", "stripe", null, false)).toBe(false);
    expect(canVoidSale("pending", "cash", "b-1", false)).toBe(false);
    expect(canVoidSale("completed", "stripe", "b-1", false)).toBe(false);
    expect(canVoidSale("completed", "cash", null, false)).toBe(false);
    expect(canVoidSale("completed", "card_external", null, false)).toBe(false);
  });
});
