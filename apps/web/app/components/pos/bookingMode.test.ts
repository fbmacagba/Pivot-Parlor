import { describe, expect, it } from "vitest";
import type { PosBooking } from "~/lib/pos";
import { bookingDayLabel, bookingTotals, bookingWhen, depositLine } from "./bookingMode";

const NO_EXTRAS = { servicesPence: 0, retailPence: 0 };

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
  commission_bearer: "shop",
  commission_rate: 0.1,
  retail_commission_rate: 0.2,
  ...over,
});

describe("bookingTotals", () => {
  it("takes the deposit off the booked price", () => {
    expect(bookingTotals(booking(), NO_EXTRAS, "", "")).toMatchObject({
      subtotalPence: 2500,
      totalPence: 2500,
      depositCreditPence: 1250,
      dueNowPence: 1250,
    });
  });

  it("adds extras to the subtotal and to what is due", () => {
    expect(bookingTotals(booking(), { servicesPence: 0, retailPence: 1000 }, "", "")).toMatchObject({ subtotalPence: 3500, dueNowPence: 2250 });
  });

  it("adds a tip to what is due", () => {
    expect(bookingTotals(booking(), NO_EXTRAS, "", "2.00")).toMatchObject({ tipPence: 200, totalPence: 2700, dueNowPence: 1450 });
  });

  it("takes a discount off what is due", () => {
    expect(bookingTotals(booking(), NO_EXTRAS, "5.00", "")).toMatchObject({ discountPence: 500, totalPence: 2000, dueNowPence: 750 });
  });

  it("owes nothing when the deposit covers the whole price", () => {
    expect(bookingTotals(booking({ deposit_credit_pence: 2500 }), NO_EXTRAS, "", "").dueNowPence).toBe(0);
  });

  it("refuses a discount that takes the total below the deposit", () => {
    const t = bookingTotals(booking(), NO_EXTRAS, "20.00", "");
    expect(t.totalPence).toBeNull();
    expect(t.dueNowPence).toBeNull();
    expect(t.discountError).toBe("The discount cannot take the total below the deposit already paid.");
  });

  it("allows a discount that lands exactly on the deposit", () => {
    expect(bookingTotals(booking(), NO_EXTRAS, "12.50", "").dueNowPence).toBe(0);
  });

  it("has no total while a field is unreadable", () => {
    const t = bookingTotals(booking(), NO_EXTRAS, "", "abc");
    expect(t.totalPence).toBeNull();
    expect(t.dueNowPence).toBeNull();
    expect(t.tipError).toBeDefined();
  });

  it("with no deposit, owes the whole total", () => {
    expect(bookingTotals(booking({ deposit_credit_pence: 0, deposit_note: "none" }), NO_EXTRAS, "", "").dueNowPence).toBe(2500);
  });
});

describe("bookingTotals with the customer bearing the commission", () => {
  const customerPays = (over: Partial<PosBooking> = {}) => booking({ commission_bearer: "customer", ...over });

  // The same literal figures as the booking worker's test "a customer-bears
  // shop with a deposit, an extra, a discount and a tip: the due amount agrees
  // with the till" (apps/workers/booking/test/booking-sale.test.ts): booked 2500
  // at 0.1, a product 1000 at 0.2, discount 100, tip 200, deposit 1250 gives
  // fee 437, total 4037, due now 2787.
  it("agrees with the booking worker on the fee, the total and what is due", () => {
    const t = bookingTotals(customerPays(), { servicesPence: 0, retailPence: 1000 }, "1.00", "2.00");
    expect(t).toMatchObject({ serviceFeePence: 437, totalPence: 4037, depositCreditPence: 1250, dueNowPence: 2787 });
  });

  it("owes the fee when the deposit covers the whole booked price", () => {
    const t = bookingTotals(customerPays({ deposit_credit_pence: 2500 }), NO_EXTRAS, "", "");
    expect(t.serviceFeePence).toBe(250);
    expect(t.dueNowPence).toBe(250);
  });

  it("adds no fee when the shop bears it", () => {
    const t = bookingTotals(booking({ deposit_credit_pence: 2500 }), NO_EXTRAS, "", "");
    expect(t.serviceFeePence).toBe(0);
    expect(t.dueNowPence).toBe(0);
  });

  it("needs no rates when the shop bears it: the quote does not send them then", () => {
    const withoutRates = booking();
    delete withoutRates.commission_rate;
    delete withoutRates.retail_commission_rate;
    const t = bookingTotals(withoutRates, { servicesPence: 0, retailPence: 1000 }, "1.00", "2.00");
    expect(t).toMatchObject({ serviceFeePence: 0, totalPence: 3600, dueNowPence: 2350 });
  });

  it("has no fee or total while the discount is unreadable", () => {
    const t = bookingTotals(customerPays(), NO_EXTRAS, "x", "");
    expect(t.totalPence).toBeNull();
    expect(t.dueNowPence).toBeNull();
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

  // Online bookings store an instant; in July London is an hour ahead of UTC.
  it("shows an online booking's instant on the shop's clock, not as stored", () => {
    expect(bookingWhen(booking({ booking_date: "2026-07-02", start_time: "2026-07-02T09:00:00.000Z" }))).toBe(
      "Sam Carter, Thu 2 Jul, 10:00",
    );
  });

  it("shows a walk-in's own clock time as written", () => {
    expect(bookingWhen(booking({ start_time: "09:30" }))).toBe("Sam Carter, Wed 2 Dec, 09:30");
  });
});
