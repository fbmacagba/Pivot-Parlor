import { describe, expect, it } from "vitest";
import { reviewRequestHtml } from "@repo/utils";

/**
 * The review-request email body, shared by "Mark as completed" (this worker)
 * and Take payment (the booking worker) so both send the identical email.
 * The customer's name comes from the public booking form, so every value is
 * escaped. @repo/utils has no test runner of its own; its modules are tested
 * here, as site-theme and safe-json are.
 */
describe("reviewRequestHtml", () => {
  it("escapes names containing < and &", () => {
    const html = reviewRequestHtml({
      customer_name: `<a href="https://evil.test">Sam</a> & co`,
      service_name: "Cut & <i>fade</i>",
      shop_name: "Smith & <Sons>",
      shop_slug: "smith-sons",
      booking_id: "bk-1",
    });
    expect(html).toContain("&lt;a href=&quot;https://evil.test&quot;&gt;Sam&lt;/a&gt; &amp; co");
    expect(html).not.toContain(`<a href="https://evil.test">`);
    expect(html).toContain("Cut &amp; &lt;i&gt;fade&lt;/i&gt;");
    expect(html).not.toContain("<i>fade</i>");
    expect(html).toContain("Smith &amp; &lt;Sons&gt;");
    expect(html).not.toContain("<Sons>");
  });

  it("names the shop and links to the review page for the booking", () => {
    const html = reviewRequestHtml({
      customer_name: "Sam Carter",
      service_name: "Skin fade",
      shop_name: "Kofi Barbers",
      shop_slug: "kofi-barbers",
      booking_id: "b123",
    });
    expect(html).toContain("Kofi Barbers");
    expect(html).toContain(`href="https://pivotparlor.com/kofi-barbers?review=b123"`);
    expect(html).toContain("Hi Sam Carter, we hope you enjoyed your appointment.");
    expect(html).toContain("Skin fade");
  });
});
