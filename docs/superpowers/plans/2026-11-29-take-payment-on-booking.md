# Take Payment on a Booking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A shop presses "Take payment" on a booking; the till opens with the booked service and the deposit credit, takes the balance by cash, own card machine or Stripe QR, records one sale tied to the booking and completes the booking.

**Architecture:** The booking worker's existing till sale (`POST /:shopId/sales`) accepts an optional `booking_id`. A new quote function in the booking worker is the single source of the booked line and the deposit credit, used by both a quote endpoint (for the screen) and the sale itself. The website's till gains a "booking mode" driven by that quote. No second sales path.

**Tech Stack:** TypeScript, Hono on Cloudflare Workers, D1 (SQLite), React Router 7, vitest-pool-workers, Playwright, Stripe Connect destination charges (sandbox).

**Spec:** `docs/superpowers/specs/2026-11-29-take-payment-on-booking-design.md`. Read it first; this plan argues from it.

## Global Constraints

- Money is integer pence. Commission only through `computeCommission` / `calculateCommissionPence`.
- DDL only as a migration in `apps/worker/src/db/migrations/`, mirrored in `apps/worker/src/db/schema.sql`, with the chain snapshot refreshed (`cd apps/worker && npx vitest run test/schema-drift.test.ts -u`).
- Shop-scoped queries carry `shop_id`; prepared statements only.
- Website → API worker → booking worker over the `BOOKING` binding. No direct calls.
- New routes go in the audit route registries (`apps/worker/src/audit/registry.ts`, `apps/workers/booking/src/audit/registry.ts`); their coverage tests fail otherwise.
- No em-dashes in user-facing text.
- Source files are CRLF. Edit existing files without changing line endings.
- Before every commit: `python -P -m aramid check --staged`. Never `--no-verify`.
- Commit and push only when the owner says so. "Commit" steps below mean: stage, run the gate, and commit on the feature branch `feat/take-payment-on-booking`; pushing and the PR wait for the owner's "go".
- Stripe is the sandbox. E2E targets staging only.
- "Open" booking = status `confirmed` or `in_progress`.
- TDD: every test is run and seen failing before its code is written.

## Review Focus

1. **Double press of a tender button** on the same booking: exactly one sale, one booking flip (Task 3 test "a second Take payment on the same booking is refused").
2. **Developer in Admin view** opening the till in booking mode for a booking of another shop than `?shopId`: quote answers 404, till shows the error and stays a counter till (Task 2 test "a booking of another shop is not found"; Task 7 test).
3. **Booking with no deposit at all** (deposits switched off): Take payment works, credit 0, no deposit line shown (Task 2 test "a booking with no deposit quotes a zero credit").
4. **Customer-bears-commission shop with a deposit**: to-pay = total incl. fee − deposit; Stripe application fee never exceeds the amount charged (Task 4 test "the application fee is the commission not yet collected, capped at the charge").
5. **Staff member's till** (`/staff/pos`) in booking mode for a booking assigned to a different staff member: allowed (shop-scoped, as the till is); the booked line keeps the booking's staff member (Task 7 test).

---

## File Structure

| File | Responsibility |
|---|---|
| `apps/worker/src/db/migrations/057_sale_deposit_credit.sql` (new) | `sales.deposit_credit_pence` |
| `apps/workers/booking/src/lib/booking-sale.ts` (new) | Quote a booking for the till; complete a booking for a sale; refusal messages |
| `apps/workers/booking/src/routes/sales.ts` | `booking_id` on the sale; quote route; void and refund rules |
| `apps/workers/booking/src/lib/sales-core.ts` | `depositCreditPence` on `SaleBatchArgs` |
| `apps/workers/booking/src/lib/sale-void.ts` | Completed booking sale is not voidable |
| `apps/workers/booking/src/routes/stripe-webhook.ts` | QR settle flips the booking; late payment refunded; deposit events leave the sale alone |
| `apps/workers/booking/src/services/review-request.ts` (new) | Review-request email, same rule as the API worker |
| `apps/worker/src/routes/sales-proxy.ts` | Forward the quote route |
| `apps/web/app/lib/pos.ts`, `apps/web/app/components/pos/PosScreen.tsx`, `apps/web/app/components/pos/bookingMode.ts` (new) | Till booking mode |
| `apps/web/app/components/admin/salesSummary.ts` | Money-taken figures exclude the deposit credit |
| `apps/web/app/routes/admin.bookings.tsx`, `apps/web/app/routes/staff.bookings_.$bookingId.tsx` | Take payment button; "Mark as completed" wording |
| `tests/e2e/take-payment.spec.ts` (new), `.github/workflows/e2e.yml` | Staging E2E |

---

### Task 1: The database column

**Files:**
- Create: `apps/worker/src/db/migrations/057_sale_deposit_credit.sql`
- Modify: `apps/worker/src/db/schema.sql` (the `sales` table), `apps/worker/src/db/chain-schema.json` (via `-u`), `apps/workers/booking/src/db/ensure-schema.ts` (the `REQUIRED` list), `CLAUDE.md` ("currently up to `056`" → `057`, both places)
- Test: `apps/workers/booking/test/schema-assert.test.ts`

**Interfaces:**
- Produces: column `sales.deposit_credit_pence INTEGER NOT NULL DEFAULT 0`.

- [ ] **Step 1: Failing test** in `schema-assert.test.ts`: `it("requires sales.deposit_credit_pence")` asserting `PRAGMA table_info(sales)` contains `deposit_credit_pence` with `dflt_value` `0` and `notnull` 1.
- [ ] **Step 2:** `cd apps/workers/booking && npx vitest run test/schema-assert.test.ts`. Expected: FAIL, column missing.
- [ ] **Step 3:** Migration: `ALTER TABLE sales ADD COLUMN deposit_credit_pence INTEGER NOT NULL DEFAULT 0;`. Add the same column to `schema.sql`. Add `["sales", ["deposit_credit_pence"]]` to `REQUIRED` (merge into the existing `sales` entry if there is one). Update `CLAUDE.md`.
- [ ] **Step 4:** `cd apps/worker && npx vitest run test/schema-drift.test.ts -u`, then `npm test` in `apps/worker` and `apps/workers/booking`. Expected: PASS (the chain replays).
- [ ] **Step 5:** Commit: `feat(db): sales.deposit_credit_pence (migration 057)`.

### Task 2: Quote a booking for the till

**Files:**
- Create: `apps/workers/booking/src/lib/booking-sale.ts`
- Modify: `apps/workers/booking/src/routes/sales.ts` (new GET route), `apps/workers/booking/src/audit/registry.ts`, `apps/worker/src/routes/sales-proxy.ts`, `apps/worker/src/audit/registry.ts`
- Test: `apps/workers/booking/test/booking-sale-quote.test.ts` (new)

**Interfaces:**
- Produces, in `booking-sale.ts`:

```ts
export type DepositNote = "none" | "credited" | "refunded" | "disputed";
export interface BookingQuote {
  bookingId: string;
  status: "confirmed" | "in_progress";
  customerName: string | null;
  customerEmail: string | null;
  bookingDate: string;
  startTime: string;
  staffId: string | null;
  /** The booked service at bookings.amount_pence, quantity 1. */
  baseLine: ResolvedLine;
  depositCreditPence: number;
  depositNote: DepositNote;
  /** bw_booking_state.deposit_application_fee_pence when credited, else 0. */
  depositFeePaidPence: number;
}
export type BookingQuoteResult =
  | { ok: true; quote: BookingQuote }
  | { ok: false; status: 400 | 404 | 409; error: string };
export async function quoteBookingSale(db: D1Database, shopId: string, bookingId: string): Promise<BookingQuoteResult>;
```

- Route: `GET /:shopId/sales/booking-quote/:bookingId` → `{ success: true, data: { booking_id, status, customer_name, booking_date, start_time, staff_id, service_id, service_name, base_price_pence, deposit_credit_pence, deposit_note } }`. Read-only: register it as exempt/read in the registry the same way `GET /:shopId/sales/:saleId` is. Declare the route BEFORE `/:shopId/sales/:saleId` so it is not captured as a sale id. The API proxy forwards `/booking-quote/:bookingId`, also declared before `/:saleId`.
- Exact refusal messages (constants exported from `booking-sale.ts`):
  - 404 `"Booking not found"` (also for a booking of another shop)
  - 400 `"This booking is not open, so payment cannot be taken for it."` (status not confirmed / in_progress)
  - 409 `"A payment for this booking is already recorded or in progress."` (a sale with this `booking_id` in status pending, completed, refunded or disputed exists)
  - 400 `"This booking holds a card hold from the old deposit flow. Complete it with Mark as completed."` (legacy hold: `stripe_payment_intent_id` set, `deposit_paid_at` null, deposit tx `pending`)
- Credit rule: `credited` when `deposit_paid_at` is set and the booking's `deposit` transaction is `captured`; credit = `deposit_amount_pence`. Deposit tx `refunded` → note `refunded`, credit 0. Deposit tx `disputed` → note `disputed`, credit 0. No deposit tx → `none`, 0.

- [ ] **Step 1: Failing tests** (seed with the helpers in `test/helpers.ts`; deposit bookings as in `test/dispute-order.test.ts` `pendingDepositBooking`, then set status/`deposit_paid_at`/tx status per case):
  - "a confirmed booking with a paid deposit quotes the booked line and the credit": `baseLine.unit_price_pence === 2500`, `baseLine.staff_id === staff`, `depositCreditPence === 1250`, `depositNote === "credited"`, `depositFeePaidPence` equals the seeded fee.
  - "an in-progress booking is quoted too".
  - "a booking with no deposit quotes a zero credit": note `"none"`.
  - "a refunded deposit earns no credit" / "a disputed deposit earns no credit".
  - "a booking of another shop is not found": 404.
  - "a pending, cancelled, completed or no-show booking is refused": 400 with the exact message.
  - "a booking that already has a live sale is refused": 409.
  - "a legacy card hold is refused": 400.
  - Route test: `GET /booking/shops/:shop/sales/booking-quote/:id` with a staff token → 200 and the JSON shape above; without a token → 401.
- [ ] **Step 2:** `npx vitest run test/booking-sale-quote.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3:** Implement `quoteBookingSale` and the route; forward it in the API proxy; registry entries.
- [ ] **Step 4:** Run the file, then `npm test` in `apps/workers/booking` and `apps/worker`. Expected: PASS, including both audit coverage tests.
- [ ] **Step 5:** Commit: `feat(booking): quote a booking for the till`.

### Task 3: A booking sale by cash, own card machine, or with nothing to pay

**Files:**
- Modify: `apps/workers/booking/src/lib/sales-core.ts` (`SaleBatchArgs.depositCreditPence?: number`, written to `sales.deposit_credit_pence`), `apps/workers/booking/src/routes/sales.ts` (POST), `apps/workers/booking/src/lib/booking-sale.ts`
- Create: `apps/workers/booking/src/services/review-request.ts`
- Test: `apps/workers/booking/test/booking-sale.test.ts` (new)

**Interfaces:**
- Consumes: `quoteBookingSale`, `BookingQuote` (Task 2).
- Request: `POST /:shopId/sales` body gains `booking_id?: string`. With it, `items` may be empty; the server prepends `quote.baseLine`. `customer_name` / `customer_email` default to the booking's. `staff_id` defaults to the booking's staff.
- Response `sale` gains `booking_id`, `deposit_credit_pence`, `due_now_pence` (`total_pence - deposit_credit_pence`).
- Produces, in `booking-sale.ts`:

```ts
/** Statements that complete an open booking for a sale. The first is the
 *  guarded flip (confirmed|in_progress -> completed); callers check its
 *  changes === 1. */
export function completeBookingStatements(db: D1Database, a: {
  shopId: string; bookingId: string; totalPence: number; commissionPence: number; nowIso: string;
}): D1PreparedStatement[];
export const DISCOUNT_BELOW_DEPOSIT = "The discount cannot take the total below the deposit already paid.";
```

- In `review-request.ts`: `export async function sendReviewRequest(env: Env, shopId: string, bookingId: string): Promise<void>`. Read `apps/worker/src/routes/bookings.ts` lines 275-300 first and apply the same rule (skipped when the shop switched review requests off, or no `RESEND_API_KEY`). Never throws; failures go to `reportError("review_request", …)`.
- Rules:
  - Sale value check: `subtotal - discount >= depositCreditPence`, else 400 `DISCOUNT_BELOW_DEPOSIT`.
  - Tender transaction amount = `total - credit`. When 0: no tender transaction, `tender_type` forced to `"cash"`, any tender value accepted.
  - Claim first: run the guarded booking flip before the sale batch (as the old checkout does at `bookings.ts:126-140`); on any later failure revert the flip to the status the quote read, and release stock. A lost flip → 409 with the Task 2 409 message.
  - On success: `bookings.amount_pence = total`, `commission_pence = commission`, `bw_booking_state.total_amount_pence = total`, `completed_at` stamped. The deposit transaction's `sale_id` stays NULL.
  - Ledger row: whole-sale commission, status `pending` (record-only rule), with `booking_id` and `sale_id` both set.
  - Audit: existing `pos.sale`, `details` gains `booking_id` and `deposit_credit_pence`.
  - After the response is decided (success only): `sendReviewRequest`, via `c.executionCtx.waitUntil`.

- [ ] **Step 1: Failing tests:**
  - "cash completes the booking and records the sale with the deposit credit": sale `status completed`, `booking_id`, `total_pence 2500`, `deposit_credit_pence 1250`; one `sale` tx `amount_pence 1250`, `captured`; booking `completed`; `bw_booking_state.completed_at` set; deposit tx `sale_id` IS NULL; ledger `commission_amount_pence` = commission on 2500, `pending`.
  - "own card machine does the same" (`card_external`).
  - "extras, a tip and a discount are added to the same sale": product line + `tip_pence 200` + `discount_pence 100` → totals per `computeCommission`; `due_now_pence = total - 1250`.
  - "nothing to pay completes the booking with no tender transaction": deposit 2500 on a 2500 booking → no `sale` tx, `tender_type cash`, booking completed.
  - "a discount below the deposit is refused": 400 `DISCOUNT_BELOW_DEPOSIT`; booking still confirmed; no sale row.
  - "a second Take payment on the same booking is refused": 409; exactly one sale.
  - "a stock shortage leaves the booking open": product with stock 0 → 400; booking still confirmed.
  - "a refunded deposit means the full price is due": `deposit_credit_pence 0`, tx amount 2500.
  - "an in-progress booking completes".
  - "a counter sale without booking_id is unchanged": `deposit_credit_pence 0`, `booking_id` null.
- [ ] **Step 2:** `npx vitest run test/booking-sale.test.ts`. Expected: FAIL (booking ignored, items required).
- [ ] **Step 3:** Implement. Stripe tender with `booking_id` answers 400 `"Not available yet"` in this task only; Task 4 replaces it.
- [ ] **Step 4:** Run the file and `npm test` in `apps/workers/booking`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(booking): take a booking's balance at the till (cash, own card machine)`.

### Task 4: A booking sale by Stripe QR

**Files:**
- Modify: `apps/workers/booking/src/routes/sales.ts` (POST, stripe branch), `apps/workers/booking/src/routes/stripe-webhook.ts` (`payment_intent.succeeded` sale path, `settleSale`, `refundOwedSale`)
- Test: `apps/workers/booking/test/booking-sale-stripe.test.ts` (new)

**Interfaces:**
- Consumes: `quoteBookingSale`, `completeBookingStatements`, `sendReviewRequest`.
- Rules:
  - Sale `pending`; booking NOT flipped. The one-live-sale check must be atomic with the insert: add to the sale batch a guard statement that fails the batch when another sale with this `booking_id` in (pending, completed, refunded, disputed) exists (same NULL-into-NOT-NULL trick `voidSale` uses, or an `INSERT … SELECT … WHERE NOT EXISTS` on the sale header with a `changes` check). A lost guard → 409.
  - Checkout amount = `total - credit`. Application fee = `min(max(0, commission - quote.depositFeePaidPence), total - credit)`.
  - Checkout metadata gains `bookingId`; `type` stays `"sale"`.
  - `payment_intent.succeeded` for a sale whose `booking_id` is set: after `settleSale` flips the sale, run `completeBookingStatements`. If the booking flip changes 0 rows (booking no longer open): void the sale (`voidSale` rule extended to allow this internal completed→voided step for this case only, or perform it before settling: check the booking first, and if not open, mark the sale `voided` and call `refundOwedSale`). The QR payment is refunded in full under idempotency key `void-refund:<saleId>`; stock is put back; the booking and deposit are untouched.
  - Ledger → `transferred` on settle, as for any Stripe sale. Then `sendReviewRequest`.
  - `checkout.session.expired` and cashier void of the pending sale: unchanged code paths; booking stays open.

- [ ] **Step 1: Failing tests** (Stripe faked as in `test/voided-sale-payment.test.ts` `spyStripe`):
  - "Stripe QR leaves the booking open until the payment lands": sale `pending`, booking `confirmed`, response has `payment_url`.
  - "the QR charge is the balance, not the total": Checkout form body `unit_amount=1250`.
  - "the application fee is the commission not yet collected, capped at the charge": commission 250, deposit fee 125 → `application_fee_amount=125`; and with customer-bears-commission the fee never exceeds the charge.
  - "the payment landing completes the sale and the booking": after `payment_intent.succeeded` → sale `completed`, booking `completed`, ledger `transferred`, deposit tx `sale_id` NULL.
  - "an expired QR page voids the sale and leaves the booking open": then a new Take payment succeeds.
  - "two QR sales for one booking cannot both exist": second POST → 409.
  - "a QR payment landing on a booking cancelled meanwhile is voided and refunded": cancel the booking, then succeeded → sale `voided`, one refund call for 1250, booking still `cancelled`.
  - "the same when the booking was marked completed by hand" and "when it was swept to no_show".
  - "a redelivered payment message changes nothing more".
- [ ] **Step 2:** Run. Expected: FAIL (400 "Not available yet").
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file, `test/voided-sale-payment.test.ts`, `test/dispute-order.test.ts`, then `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(booking): take a booking's balance by Stripe QR`.

### Task 5: Voids, refunds, and deposit events after completion

**Files:**
- Modify: `apps/workers/booking/src/lib/sale-void.ts` (`VoidableSale` gains `booking_id: string | null`; `voidRefusal`; the SQL guard in `voidSale`), `apps/workers/booking/src/routes/sales.ts` (void route SELECT, `priceSaleRefund`), `apps/workers/booking/src/routes/stripe-webhook.ts` (`setLedgerStatus` for booking-path events)
- Test: `apps/workers/booking/test/booking-sale-after.test.ts` (new)

**Interfaces:**
- `voidRefusal`: a `completed` sale with `booking_id` set → `"This sale completed a booking. Refund it instead."`. The `voidSale` SQL guard gets the same condition (`AND NOT (status = 'completed' AND booking_id IS NOT NULL)`), except for Task 4's internal late-payment void, which uses its own guarded statement.
- `priceSaleRefund`: `refundable = subtotal - discount - deposit_credit_pence - refunded_pence`. When the cap reduces `refundPence` below the priced sum, scale `refundServicesPence` and `refundRetailPence` by the same ratio (integer pence, remainder to services) BEFORE computing `commissionReversalPence`.
- Webhook: the booking-path `setLedgerStatus(db, bookingId, null, to)` updates only ledger rows `WHERE booking_id = ? AND sale_id IS NULL`. The `from`-qualified form used by `payment_intent.succeeded` is unchanged.

- [ ] **Step 1: Failing tests:**
  - "a completed cash booking sale cannot be voided": 400 with the exact message; sale and booking unchanged.
  - "a pending QR booking sale can be voided, and the booking stays open".
  - "a till refund on a booking sale is capped at what was paid at the till": 2500 sale, 1250 credit, refund the whole service line → `refundPence 1250`; commission reversed = commission on 1250.
  - "nothing is refundable once the till part is refunded": second refund → 400 "Nothing left to refund on this sale".
  - "a counter sale's refund pricing is unchanged" (regression, credit 0).
  - "a deposit refunded in Stripe after completion marks the deposit only": `charge.refunded` for the deposit PI → deposit tx `refunded`; sale `completed`, `refunded_pence 0`, sale's ledger row unchanged.
  - "a deposit disputed after completion marks the deposit only".
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run the file, `test/returns.test.ts`, `test/audit-webhook.test.ts`, `npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(booking): void, refund and deposit rules for booking sales`.

### Task 6: Sales list, sale detail and money-taken figures

**Files:**
- Modify: `apps/workers/booking/src/routes/sales.ts` (GET list and GET detail SELECTs add `deposit_credit_pence`; detail adds `deposit_note` from the booking's deposit tx), `apps/web/app/components/admin/salesSummary.ts`, the sale detail component the Sales pages render (find it from `apps/web/app/routes/admin.sales.tsx`)
- Test: `apps/web/app/components/admin/salesSummary.test.ts` (existing or new), booking worker `test/booking-sale.test.ts` (extend)

**Interfaces:**
- `SummarySale` gains `deposit_credit_pence?: number`. `gross_pence` and each tender's `gross_pence` add `total_pence - (deposit_credit_pence ?? 0)`.
- Sale detail copy: `Deposit already paid` with `-£x`; when `deposit_note` is `refunded` → `Deposit refunded`; `disputed` → `Deposit disputed`.

- [ ] **Step 1: Failing tests:** "a booking sale counts only the money taken at the till" (`total 2500`, credit 1250, cash → gross 1250, cash 1250); "a counter sale is counted whole"; booking worker: list and detail return `deposit_credit_pence`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. The day-close summary (`day.ts`) is NOT changed (spec: sold figures stay whole).
- [ ] **Step 4:** `npx vitest run` in `apps/web` and `apps/workers/booking`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat(web): sales figures and detail show a booking's deposit credit`.

### Task 7: The till in booking mode

**Files:**
- Create: `apps/web/app/components/pos/bookingMode.ts`, `apps/web/app/components/pos/bookingMode.test.ts`
- Modify: `apps/web/app/lib/pos.ts` (`posLoader` reads `?booking=<id>`, loads the quote; `posAction` forwards `booking_id`), `apps/web/app/components/pos/PosScreen.tsx`, `apps/web/app/components/pos/posTotals.ts` only if needed
- Test: `bookingMode.test.ts`, `apps/web/app/lib/pos.test.ts` (new or existing)

**Interfaces:**
- URL: `/admin/pos?booking=<bookingId>` and `/staff/pos?booking=<bookingId>` (with `shopId` for a developer, via the existing `withShopId`).
- Loader data gains `booking: PosBooking | null` and `bookingError: string | null`:

```ts
export interface PosBooking {
  booking_id: string; customer_name: string | null; booking_date: string; start_time: string;
  staff_id: string | null; service_id: string; service_name: string; base_price_pence: number;
  deposit_credit_pence: number; deposit_note: "none" | "credited" | "refunded" | "disputed";
}
```

- `bookingMode.ts` (pure): `bookingTotals(booking, extrasSubtotalPence, discountPounds, tipPounds)` → `{ subtotalPence, discountPence, tipPence, totalPence, depositCreditPence, dueNowPence }`, built on `posTotals`; `depositLine(booking)` → `{ label, amountPence } | null` with labels `Deposit already paid` / `The deposit was refunded` / `The deposit is disputed with the customer's bank`.
- Screen rules (spec "The till in booking mode"): header `Taking payment for: <name>, <date>, <time>` and a `Leave booking` link to the plain till; booked line labelled `<service> (booked)` with no remove control; `Deposit already paid` and `To pay now` rows; when `dueNowPence === 0` the tender buttons are replaced by one `Complete booking` button (submits tender `cash`); the cart may be empty of extras. Where the commission-bearer fee is not known client-side, `To pay now` is taken from the server's sale response after submit, exactly as the till's total is today.
- A quote error (`bookingError`) renders as an alert above an ordinary counter till.
- After a successful booking sale the after-sale screen's `New sale` returns to the Bookings page of that role, not to an empty till.

- [ ] **Step 1: Failing tests:** `bookingTotals` cases (credit 1250 on 2500 → due 1250; with a 1000 product → due 2250; tip added; discount; zero due); `depositLine` labels; loader: `?booking=` calls `/api/shops/<shop>/sales/booking-quote/<id>` and returns `booking`; a failed quote returns `bookingError` and `booking: null`; action: `booking_id` is in the body posted to `/api/shops/<shop>/sales` and an empty extras cart is accepted in booking mode; a developer's `shopId` is carried; staff role quote for a booking assigned to another staff member still loads and keeps `staff_id`.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run`, `npx tsc`, `npx eslint app` in `apps/web`. Expected: clean.
- [ ] **Step 5:** Look at it: run the local stack (memory note "Local stack for browser checks"), open `/admin/pos?booking=<a seeded booking>`, confirm the header, fixed line, deposit row and tender buttons render at desktop and phone widths. Kill leftover `workerd` afterwards.
- [ ] **Step 6:** Commit: `feat(web): the till takes payment for a booking`.

### Task 8: The buttons, and "Mark as completed" wording

**Files:**
- Modify: `apps/web/app/routes/admin.bookings.tsx`, `apps/web/app/routes/staff.bookings_.$bookingId.tsx`
- Test: the existing tests beside those routes (find with `ls apps/web/app/routes | grep -i bookings`), or new `admin.bookings.takePayment.test.tsx`

**Interfaces:**
- `Take payment` is a link (not a form post) to `withShopId("/admin/pos?booking=<id>", shopId)` / `/staff/pos?booking=<id>`, shown when status is `confirmed` or `in_progress`.
- "Mark as completed" dialog copy (admin), replacing the revenue sentence:
  - First paragraph: `This only changes the booking's status. No payment is recorded. To record what the customer pays today, use Take payment.`
  - When the booking has a creditable deposit (existing helper near `admin.bookings.tsx:77`): add `The <£x> deposit is already paid. The balance will not be recorded.`
  - Keep the existing review-request sentence and the "can change the status again" paragraph.
- Staff page: the same sentence shown as a note under its `Complete` control.

- [ ] **Step 1: Failing tests:** button present for confirmed and in_progress, absent for pending/cancelled/completed/no_show; href exact, including a developer's `shopId`; dialog shows the new copy and the deposit sentence only with a creditable deposit; no em-dash in the new strings.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** `npx vitest run`, `npx tsc`, `npx eslint app` in `apps/web`; then the whole repo: `npm test`, `npm run check-types`, `npm run lint` from the root. Expected: clean.
- [ ] **Step 5:** Commit: `feat(web): Take payment on a booking; Mark as completed says it records no payment`.

### Task 9: Staging E2E

**Files:**
- Create: `tests/e2e/take-payment.spec.ts`
- Modify: `.github/workflows/e2e.yml` (add the spec to the FULL list)

**Interfaces:**
- Consumes the staging fixture `POST /api/shops/:shopId/e2e/paid-deposit-booking` (see `tests/e2e/deposit-refunds.spec.ts` for set-up, sign-in helpers and the `X-E2E-Test-Mock` header).

- [ ] **Step 1:** Write the spec, serial: set-up (shop, staff, service, paid-deposit booking); owner opens Bookings, presses `Take payment`; the till shows `Taking payment for`, the booked line, `Deposit already paid`, `To pay now`; pays by `Cash`; the booking reads `Completed`; the Sales page lists the sale with `Deposit already paid`; "Mark as completed" on a second booking shows `No payment is recorded`.
- [ ] **Step 2:** `npx playwright test tests/e2e/take-payment.spec.ts --list` parses. The spec can only pass against staging once the PR's code is deployed there by the E2E workflow; do not point it at production.
- [ ] **Step 3:** Add to FULL in `e2e.yml`.
- [ ] **Step 4:** Commit: `test(e2e): take payment on a booking, on staging`.

### After the tasks

- Whole-repo `npm test`, `npm run check-types`, `npm run lint`: all clean, output read, failures reported by name.
- Report to the owner in plain language and wait for "go" (push + PR with the `e2e` label), then for "merge".
- After merge and deploy: sandbox check by hand on staging, Take payment by Stripe QR with the test card `4242 4242 4242 4242`.
