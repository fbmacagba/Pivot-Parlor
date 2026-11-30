import type { Page } from "@playwright/test";
import { acknowledgePlatformCookieNotice, setE2eCookies } from "./e2e-cookies";
import { expect, test } from "./fixtures";

/**
 * Taking the balance of a booking at the till, end to end on staging, through
 * the real screens.
 *
 * A real card deposit cannot be paid in an automated test, so the two bookings
 * are written by the staging-only fixture (the API worker's
 * routes/e2e-fixtures.ts), the same one deposit-refunds.spec.ts uses: each is
 * a confirmed booking of a £12.00 service with a £6.00 deposit that reads as
 * paid. There is no fixture for a booking with no deposit, so that variant is
 * not covered here. Paying by Stripe QR is not covered either: a hosted Stripe
 * page is checked by hand after a deploy.
 *
 *  1. The owner presses "Take payment" on a booking, the till shows the booked
 *     line, the deposit and the £6.00 left to pay, cash completes it, the
 *     booking reads as completed and the Sales page lists the sale.
 *  2. "Mark as completed" on the other booking still works, and its dialog
 *     says no payment is recorded.
 *
 * Requires DEV_PASSWORD and API_BASE (the staging API worker; set in e2e.yml).
 */

async function signIn(page: Page, email: string, password: string) {
  await page.context().clearCookies();
  await page.goto("/login");
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 20_000 });
}

async function session(page: Page): Promise<{ role?: string; shop_id?: string | null; token: string }> {
  const cookie = (await page.context().cookies()).find((c) => c.name === "pp_session");
  if (!cookie) throw new Error("no pp_session cookie: not signed in");
  const payload = JSON.parse(Buffer.from(cookie.value.split(".")[1], "base64url").toString("utf8"));
  return { role: payload.role, shop_id: payload.shop_id, token: cookie.value };
}

/** Open a booking's detail drawer from the owner's bookings list. */
async function openBooking(page: Page, customer: string) {
  await page.goto("/admin/bookings");
  await page.getByRole("button").filter({ hasText: customer }).first().click();
  const drawer = page.getByRole("dialog", { name: "Booking detail" });
  await expect(drawer).toBeVisible();
  return drawer;
}

test.describe.serial("take payment on a booking", () => {
  const devPassword = process.env.DEV_PASSWORD;
  const apiBase = process.env.API_BASE;
  const uniqueId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = { email: `e2e-takepay-owner-${uniqueId}@example.com`, password: `E2e!${uniqueId}Admin9` };
  const staffUser = { email: `e2e-takepay-staff-${uniqueId}@example.com`, password: `E2e!${uniqueId}Staff9` };
  const tillCustomer = `Till Customer ${uniqueId}`;
  const completeCustomer = `Complete Customer ${uniqueId}`;
  const serviceName = "E2E Take Payment Cut";
  let tillBooking = "";
  let completeBooking = "";

  test.beforeEach(async ({ page }) => {
    await acknowledgePlatformCookieNotice(page);
  });

  test("set up: a shop, its owner, a staff member and two bookings with a paid deposit", async ({ page, context }) => {
    test.setTimeout(120_000);
    if (!devPassword) throw new Error("Missing required env var: DEV_PASSWORD");
    if (!apiBase) throw new Error("Missing required env var: API_BASE");

    // A fresh e2e- shop (scripts/cleanup-e2e-shops.mjs removes it next run).
    await setE2eCookies(context, [{ name: "e2e_legacy_onboard", value: "1" }]);
    await signIn(page, "dev@pivotparlor.com", devPassword);
    const dev = await session(page);
    expect(dev.role).toBe("developer");
    await page.goto("/dev/shops");
    await page.getByRole("button", { name: /new shop/i }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByLabel("Shop name").fill(`E2E Take Payment ${uniqueId}`);
    await page.getByLabel(/owner email/i).fill(owner.email);
    await page.getByRole("button", { name: /create shop/i }).click();
    const inviteLink = page.getByText(/\/invite\/[a-f0-9]{64}/);
    await expect(inviteLink).toBeVisible({ timeout: 15_000 });
    const invitePath = (await inviteLink.textContent())?.match(/\/invite\/[a-f0-9]{64}/)?.[0];
    expect(invitePath, "the create-shop dialog shows an invite link").toBeTruthy();

    await context.clearCookies();
    await page.goto(invitePath!);
    await page.getByLabel("Full name").fill("E2E Take Payment Owner");
    await page.getByLabel(/^Password$/).fill(owner.password);
    await page.getByLabel(/confirm password/i).fill(owner.password);
    await page.getByRole("checkbox").check();
    await page.getByRole("button", { name: /activate account/i }).click();
    await page.waitForURL((u) => !u.pathname.startsWith("/invite"), { timeout: 20_000 });
    const me = await session(page);
    expect(me.role).toBe("admin");
    const shopId = me.shop_id!;
    expect(shopId).toBeTruthy();

    const ownerHeaders = { Authorization: `Bearer ${me.token}` };
    const staff = await page.request.post(`${apiBase}/api/shops/${shopId}/staff`, {
      headers: ownerHeaders,
      data: { display_name: "E2E Take Payment Staff", email: staffUser.email, password: staffUser.password },
    });
    expect(staff.status(), await staff.text()).toBe(201);
    const staffId = ((await staff.json()) as { data: { id: string } }).data.id;

    const service = await page.request.post(`${apiBase}/api/shops/${shopId}/services`, {
      headers: ownerHeaders,
      data: { name: serviceName, duration_min: 30, price_pence: 1200 },
    });
    expect(service.status(), await service.text()).toBe(201);
    const serviceId = ((await service.json()) as { data: { id: string } }).data.id;

    // The fixture is a developer's to call, and only exists on staging.
    const paidDeposit = async (slot: number, customer: string) => {
      const res = await page.request.post(`${apiBase}/api/shops/${shopId}/e2e/paid-deposit-booking`, {
        headers: { Authorization: `Bearer ${dev.token}`, "X-E2E-Test-Mock": "1" },
        data: { staff_id: staffId, service_id: serviceId, slot, customer_name: customer },
      });
      expect(res.status(), await res.text()).toBe(201);
      const { data } = (await res.json()) as { data: { booking_id: string; deposit_pence: number } };
      expect(data.deposit_pence).toBe(600);
      return data.booking_id;
    };
    tillBooking = await paidDeposit(0, tillCustomer);
    completeBooking = await paidDeposit(1, completeCustomer);
  });

  test("the owner takes the balance in cash: the booking completes and the sale is listed", async ({ page }) => {
    test.setTimeout(180_000);
    expect(tillBooking, "the set-up test made the bookings").toBeTruthy();
    await signIn(page, owner.email, owner.password);
    expect((await session(page)).role).toBe("admin");

    // From the booking's drawer to the till in booking mode.
    const drawer = await openBooking(page, tillCustomer);
    await expect(drawer.getByLabel(`Change status for ${tillCustomer}`)).toHaveValue("confirmed");
    await drawer.getByRole("link", { name: "Take payment" }).click();
    await page.waitForURL(/\/admin\/pos\?.*booking=/, { timeout: 20_000 });

    await expect(page.getByText(`Taking payment for: ${tillCustomer}`)).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText(`${serviceName} (booked)`)).toBeVisible();
    // £12.00 service, £6.00 deposit already paid, £6.00 left to pay.
    const totals = page.locator("dl").filter({ hasText: "To pay now" });
    await expect(totals).toContainText("Deposit already paid");
    await expect(totals).toContainText("-£6.00");
    await expect(totals).toContainText(/To pay now\s*£6\.00/);

    await page.getByRole("button", { name: "Cash", exact: true }).click();
    await page.getByRole("button", { name: "Complete sale" }).click();

    await expect(page.getByRole("heading", { name: "Sale complete" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("Deposit already paid")).toBeVisible();
    // Each figure is read from its own row: the total is the full £12.00, what was paid now is £6.00.
    await expect(page.locator("dl > div").filter({ has: page.getByText("Total", { exact: true }) })).toHaveText(
      /^Total\s*£12\.00$/,
    );
    await expect(page.locator("dl > div").filter({ has: page.getByText("Paid now", { exact: true }) })).toHaveText(
      /^Paid now\s*£6\.00$/,
    );

    // "New sale" goes back to the Bookings page, where the booking now reads as completed.
    await page.getByRole("button", { name: "New sale" }).click();
    await page.waitForURL(/\/admin\/bookings/, { timeout: 20_000 });
    const after = await openBooking(page, tillCustomer);
    await expect(after.getByLabel(`Change status for ${tillCustomer}`)).toHaveValue("completed");
    await expect(after.getByRole("link", { name: "Take payment" })).toHaveCount(0);

    // The sale is on today's Sales page: the £6.00 taken in cash, plus the deposit.
    await page.goto("/admin/sales");
    const sale = page.getByRole("listitem").filter({ hasText: "plus £6.00 deposit" });
    await expect(sale).toHaveCount(1);
    await expect(sale).toContainText("Cash");
    await expect(sale).toContainText(/£6\.00\s*plus £6\.00 deposit/);
  });

  test("Mark as completed still works, and says no payment is recorded", async ({ page }) => {
    test.setTimeout(120_000);
    expect(completeBooking, "the set-up test made the bookings").toBeTruthy();
    await signIn(page, owner.email, owner.password);

    const drawer = await openBooking(page, completeCustomer);
    await drawer.getByLabel(`Change status for ${completeCustomer}`).selectOption("completed");

    const dialog = page.getByRole("dialog", { name: "Mark this booking as completed?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("No payment is recorded.");
    await expect(dialog).toContainText("The £6.00 deposit is already paid. The balance will not be recorded.");
    await dialog.getByRole("button", { name: "Mark as completed" }).click();
    await expect(dialog).toHaveCount(0, { timeout: 30_000 });

    await expect(drawer.getByLabel(`Change status for ${completeCustomer}`)).toHaveValue("completed");
  });
});
