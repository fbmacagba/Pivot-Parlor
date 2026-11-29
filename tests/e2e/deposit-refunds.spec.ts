import type { Page } from "@playwright/test";
import { acknowledgePlatformCookieNotice, setE2eCookies } from "./e2e-cookies";
import { expect, test } from "./fixtures";

/**
 * Card-deposit refunds, end to end on staging, through the real screens.
 *
 * A real card deposit cannot be paid in an automated test, so the two
 * bookings here are written by the staging-only fixture (the API worker's
 * routes/e2e-fixtures.ts) with a deposit that reads as paid. Their refund is
 * treated as done without calling Stripe (the booking worker's lib/e2e.ts).
 * Everything between is the real thing: the screens, the request, the
 * approval rules, the cancellation, the records.
 *
 *  1. The staff member asks for the deposit back on their own booking.
 *  2. The owner approves it on the Refunds page: the booking is cancelled and
 *     its deposit reads as refunded.
 *  3. The owner cancels the other booking as the shop: the deposit goes back
 *     at once, with no evidence needed, recorded as a shop cancellation.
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

test.describe.serial("card-deposit refunds", () => {
  const devPassword = process.env.DEV_PASSWORD;
  const apiBase = process.env.API_BASE;
  const uniqueId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = { email: `e2e-deposit-owner-${uniqueId}@example.com`, password: `E2e!${uniqueId}Admin9` };
  const staffUser = { email: `e2e-deposit-staff-${uniqueId}@example.com`, password: `E2e!${uniqueId}Staff9` };
  const askCustomer = `Ask Customer ${uniqueId}`;
  const shopCustomer = `Shop Customer ${uniqueId}`;
  const staffReason = `Customer rang to say they have moved away ${uniqueId}`;
  let askBooking = "";
  let shopBooking = "";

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
    await page.getByLabel("Shop name").fill(`E2E Deposits ${uniqueId}`);
    await page.getByLabel(/owner email/i).fill(owner.email);
    await page.getByRole("button", { name: /create shop/i }).click();
    const inviteLink = page.getByText(/\/invite\/[a-f0-9]{64}/);
    await expect(inviteLink).toBeVisible({ timeout: 15_000 });
    const invitePath = (await inviteLink.textContent())?.match(/\/invite\/[a-f0-9]{64}/)?.[0];
    expect(invitePath, "the create-shop dialog shows an invite link").toBeTruthy();

    await context.clearCookies();
    await page.goto(invitePath!);
    await page.getByLabel("Full name").fill("E2E Deposit Owner");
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
      data: { display_name: "E2E Deposit Staff", email: staffUser.email, password: staffUser.password },
    });
    expect(staff.status(), await staff.text()).toBe(201);
    const staffId = ((await staff.json()) as { data: { id: string } }).data.id;

    const service = await page.request.post(`${apiBase}/api/shops/${shopId}/services`, {
      headers: ownerHeaders,
      data: { name: "E2E Deposit Cut", duration_min: 30, price_pence: 1200 },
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
    askBooking = await paidDeposit(0, askCustomer);
    shopBooking = await paidDeposit(1, shopCustomer);
  });

  test("a staff member asks for the deposit back on their own booking", async ({ page }) => {
    test.setTimeout(120_000);
    expect(askBooking, "the set-up test made the bookings").toBeTruthy();
    await signIn(page, staffUser.email, staffUser.password);
    expect((await session(page)).role).toBe("staff");

    await page.goto(`/staff/bookings/${askBooking}`);
    const deposit = page.getByRole("region", { name: "Deposit" });
    await expect(deposit).toContainText("The customer paid a deposit of £6.00.");
    await deposit.getByRole("button", { name: "Ask for the deposit back" }).click();
    await deposit.getByLabel(/Why is this refund due/).fill(staffReason);
    await deposit.getByRole("button", { name: /^Request refund of £6\.00$/ }).click();
    await expect(deposit.getByRole("status")).toContainText("No money has moved", { timeout: 20_000 });

    // It waits, and cannot be asked for twice: the button is gone after a reload.
    await page.reload();
    await expect(deposit).toContainText("waiting for the owner");
    await expect(deposit.getByRole("button", { name: "Ask for the deposit back" })).toHaveCount(0);

    // It shows under the staff member's own requests, with nowhere to approve it.
    await page.goto("/staff/refunds");
    await expect(page.getByRole("listitem").filter({ hasText: staffReason })).toBeVisible();
    await expect(page.getByRole("button", { name: /approve/i })).toHaveCount(0);
  });

  test("the owner approves it: the booking is cancelled and the deposit reads as refunded", async ({ page }) => {
    test.setTimeout(180_000);
    expect(askBooking, "the set-up test made the bookings").toBeTruthy();
    await signIn(page, owner.email, owner.password);
    expect((await session(page)).role).toBe("admin");

    // Before approval the booking still stands and still holds its deposit.
    const before = await openBooking(page, askCustomer);
    await expect(before).toContainText("Deposit paid");
    await expect(before.getByLabel(`Change status for ${askCustomer}`)).toHaveValue("confirmed");

    await page.goto("/admin/refunds");
    const waiting = page.getByRole("region", { name: /Waiting for your decision/ });
    const request = waiting.getByRole("listitem").filter({ hasText: staffReason });
    await expect(request).toBeVisible();
    await expect(request).toContainText("Booking deposit");
    await request.getByRole("button", { name: "Approve refund" }).click();
    const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("to the customer's card");
    await dialog.getByRole("button", { name: /^Approve and refund £6\.00$/ }).click();
    const decided = page.getByRole("region", { name: "Decided" });
    await expect(decided.getByRole("listitem").filter({ hasText: staffReason })).toBeVisible({ timeout: 30_000 });
    await expect(waiting.getByRole("listitem").filter({ hasText: staffReason })).toHaveCount(0);

    const after = await openBooking(page, askCustomer);
    await expect(after.getByLabel(`Change status for ${askCustomer}`)).toHaveValue("cancelled");
    await expect(after).toContainText("Refunded");
    await expect(after).not.toContainText("Deposit paid");
  });

  test("the owner cancels a booking as the shop: the deposit goes back at once", async ({ page }) => {
    test.setTimeout(180_000);
    expect(shopBooking, "the set-up test made the bookings").toBeTruthy();
    await signIn(page, owner.email, owner.password);

    const drawer = await openBooking(page, shopCustomer);
    await expect(drawer).toContainText("Deposit paid");
    await drawer.getByLabel(`Change status for ${shopCustomer}`).selectOption("cancelled");

    // A paid deposit makes cancelling a money decision: keep, ask, or the shop cancels.
    const choice = page.getByRole("dialog", { name: "Cancel this booking?" });
    await expect(choice).toContainText("The customer paid a £6.00 deposit.");
    await expect(choice.getByRole("button", { name: "Cancel and keep deposit" })).toBeVisible();
    await choice.getByRole("button", { name: "The shop is cancelling" }).click();
    const confirm = page.getByRole("dialog", { name: "Cancel as the shop and refund?" });
    await confirm.getByRole("button", { name: /^Cancel booking and refund £6\.00$/ }).click();
    await expect(confirm).toHaveCount(0, { timeout: 30_000 });

    await expect(drawer.getByLabel(`Change status for ${shopCustomer}`)).toHaveValue("cancelled");
    await expect(drawer).toContainText("Refunded");

    // On the Refunds page it is decided already, with nothing left waiting.
    await page.goto("/admin/refunds");
    const decided = page.getByRole("region", { name: "Decided" });
    await expect(decided.getByRole("listitem").filter({ hasText: shopCustomer })).toBeVisible();
    await expect(
      page.getByRole("region", { name: /Waiting for your decision/ }).getByRole("listitem").filter({ hasText: shopCustomer }),
    ).toHaveCount(0);
  });
});
