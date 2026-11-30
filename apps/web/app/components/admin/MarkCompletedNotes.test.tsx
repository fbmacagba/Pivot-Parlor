import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MarkCompletedNotes } from "./MarkCompletedNotes";

const render = (depositPence: number | null) =>
  renderToStaticMarkup(createElement(MarkCompletedNotes, { customerName: "Sam Carter", depositPence }));

describe("MarkCompletedNotes", () => {
  it("says only the status changes, and no longer talks of revenue", () => {
    const html = render(null);
    expect(html).toContain("This only changes the booking&#x27;s status. No payment is recorded.");
    expect(html).toContain("use Take payment.");
    expect(html).not.toContain("completed revenue");
    expect(html).not.toContain("commission");
    expect(html).not.toContain("deposit is already paid");
  });

  it("keeps the review sentence and the change-again paragraph", () => {
    const html = render(null);
    expect(html).toContain("Sam Carter is emailed a request to leave a review");
    expect(html).toContain("You can change the status again afterwards");
  });

  it("adds the deposit sentence with a creditable deposit", () => {
    const html = render(1250);
    expect(html).toContain("The £12.50 deposit is already paid. The balance will not be recorded.");
  });

  it("has no em-dash", () => {
    expect(render(1250)).not.toContain("—");
  });
});
