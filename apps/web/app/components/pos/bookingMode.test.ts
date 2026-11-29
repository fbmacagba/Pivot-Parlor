import { describe, expect, it } from "vitest";
import type { PosBooking } from "~/lib/pos";
import { bookingDayLabel, bookingTotals, bookingWhen, depositLine } from "./bookingMode";

const booking = (over: Partial<PosBooking> = {}): PosBooking => ({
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
  ...over,
});

describe("bookingTotals", () => {
  it("takes the deposit off the booked price", () => {
    expect(bookingTotals(booking(), 0, "", "")).toMatchObject({
      subtotalPence: 2500,
      totalPence: 2500,
      depositCreditPence: 1250,
      dueNowPence: 1250,
    });
  });

  it("adds extras to the subtotal and to what is due", () => {
    expect(bookingTotals(booking(), 1000, "", "")).toMatchObject({ subtotalPence: 3500, dueNowPence: 2250 });
  });

  it("adds a tip to what is due", () => {
    expect(bookingTotals(booking(), 0, "", "2.00")).toMatchObject({ tipPence: 200, totalPence: 2700, dueNowPence: 1450 });
  });

  it("takes a discount off what is due", () => {
    expect(bookingTotals(booking(), 0, "5.00", "")).toMatchObject({ discountPence: 500, totalPence: 2000, dueNowPence: 750 });
  });

  it("owes nothing when the deposit covers the whole price", () => {
    expect(bookingTotals(booking({ deposit_credit_pence: 2500 }), 0, "", "").dueNowPence).toBe(0);
  });

  it("refuses a discount that takes the total below the deposit", () => {
    const t = bookingTotals(booking(), 0, "20.00", "");
    expect(t.totalPence).toBeNull();
    expect(t.dueNowPence).toBeNull();
    expect(t.discountError).toBe("The discount cannot take the total below the deposit already paid.");
  });

  it("allows a discount that lands exactly on the deposit", () => {
    expect(bookingTotals(booking(), 0, "12.50", "").dueNowPence).toBe(0);
  });

  it("has no total while a field is unreadable", () => {
    const t = bookingTotals(booking(), 0, "", "abc");
    expect(t.totalPence).toBeNull();
    expect(t.dueNowPence).toBeNull();
    expect(t.tipError).toBeDefined();
  });

  it("with no deposit, owes the whole total", () => {
    expect(bookingTotals(booking({ deposit_credit_pence: 0, deposit_note: "none" }), 0, "", "").dueNowPence).toBe(2500);
  });
});

describe("depositLine", () => {
  it("names a credited deposit", () => {
    expect(depositLine(booking())).toEqual({ label: "Deposit already paid", amountPence: 1250 });
  });

  it("says so when the deposit was refunded", () => {
    expect(depositLine(booking({ deposit_credit_pence: 0, deposit_note: "refunded" }))).toEqual({
      label: "The deposit was refunded",
      amountPence: 0,
    });
  });

  it("says so when the deposit is disputed", () => {
    expect(depositLine(booking({ deposit_credit_pence: 0, deposit_note: "disputed" }))).toEqual({
      label: "The deposit is disputed with the customer's bank",
      amountPence: 0,
    });
  });

  it("has no line when there was no deposit", () => {
    expect(depositLine(booking({ deposit_credit_pence: 0, deposit_note: "none" }))).toBeNull();
  });
});

describe("bookingWhen", () => {
  it("names the customer, day and time", () => {
    expect(bookingDayLabel("2026-12-02")).toBe("Wed 2 Dec");
    expect(bookingWhen(booking())).toBe("Sam Carter, Wed 2 Dec, 10:00");
  });

  it("copes with no customer name and an unreadable date", () => {
    expect(bookingWhen(booking({ customer_name: null, booking_date: "soon" }))).toBe("the customer, soon, 10:00");
  });
});
