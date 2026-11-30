import { describe, expect, it } from "vitest";
import { canTakePayment, depositNotRecordedNote, NO_PAYMENT_NOTE } from "./takePayment";

describe("canTakePayment", () => {
  it.each(["confirmed", "in_progress"])("is true for %s", (status) => {
    expect(canTakePayment(status)).toBe(true);
  });

  it.each(["pending", "cancelled", "completed", "no_show", ""])("is false for %s", (status) => {
    expect(canTakePayment(status)).toBe(false);
  });
});

describe("the Mark as completed copy", () => {
  it("says no payment is recorded", () => {
    expect(NO_PAYMENT_NOTE).toBe(
      "This only changes the booking's status. No payment is recorded. To record what the customer pays today, use Take payment.",
    );
  });

  it("names the deposit", () => {
    expect(depositNotRecordedNote(1250)).toBe("The £12.50 deposit is already paid. The balance will not be recorded.");
  });

  it("has no em-dash", () => {
    expect(NO_PAYMENT_NOTE + depositNotRecordedNote(1250)).not.toContain("—");
  });
});
