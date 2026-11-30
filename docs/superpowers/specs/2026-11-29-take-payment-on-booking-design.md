# Take payment on a booking: design

Date: 2026-11-29. Status: approved by the owner on 2026-11-29; built on
branch `feat/take-payment-on-booking`.

## Why

A customer who books online pays a deposit through Stripe. The booking page
tells them "the remaining balance is settled at your appointment". Nothing in
the app records that happening. Today the shop presses "Mark as completed",
which only changes the booking's status:

- no payment is recorded, and nothing says how the balance was paid;
- the deposit is never tied to a sale;
- the balance never appears on the Sales page or in the day's totals;
- commission on the balance is a figure on a dashboard with no ledger row.

Found on 2026-11-29 during the Stripe sandbox pass on staging.

## What the owner asked for

When the customer turns up, the shop presses **Take payment** on the booking.
The till opens with the booked service already in the cart and the deposit
already taken off. The shop takes the rest by cash, its own card machine or a
Stripe QR payment. The booking is completed and the money is recorded.

Owner decisions (2026-11-29):

- Take the balance **through the till**, not through the old unused checkout
  and not by leaving it outside the app.
- **Keep "Mark as completed"** for a booking settled outside the app; its
  wording must say plainly that no payment is recorded.

## Goals

1. One press from a confirmed booking to a till that is ready to charge the
   right amount.
2. The deposit already paid is credited by the server, never typed in.
3. The balance can be taken by any tender the till already supports: cash,
   own card machine (`card_external`), Stripe QR (`stripe`).
4. The result is one sale on the existing sales spine, tied to the booking,
   with commission recorded on the whole amount.
5. The booking becomes completed when, and only when, the money is taken.
6. The shop can add products, another service, a discount or a tip to the
   same payment, as on any till sale.

## Non-goals

- Reviving the booking worker's old appointment checkout
  (`POST /:shopId/bookings/:bookingId/checkout`). It stays as it is, unused.
- Card entry inside the dashboard (Stripe.js). The till deliberately has none.
- Check-in. Take payment does not require the booking to be checked in.
- Bookings holding a legacy uncaptured card hold (a deposit that was never
  charged: `stripe_payment_intent_id` set, `deposit_paid_at` empty, deposit
  transaction `pending`). Take payment refuses these with a clear message.
- Refunding the deposit part of a completed booking sale from the app (see
  Refunds below).
- Switching Stripe to live mode. Everything here is built and proven on the
  Stripe sandbox (owner decision 2026-11-29).

## Anti-goals

- A customer charged the full price when a good deposit exists.
- A deposit credited twice, or credited after it was refunded.
- A booking marked completed while its QR payment is still unpaid.
- Day totals that count the deposit as money taken at the till today.
- A second, parallel way of recording sales or commission.

## Approaches considered

1. **Extend the till's sale so it can be tied to a booking (chosen).** The
   existing `POST /:shopId/sales` in the booking worker accepts an optional
   booking id. The server adds the booked service at its agreed price, works
   out the deposit credit, and records one sale. Reuses the till screen, all
   three tenders, stock, commission and audit. Chosen by Claude as the build
   route; the owner chose "through the till" at product level.
2. **Revive the old appointment checkout.** Already written and tested, but
   card only, needs card entry in the dashboard and needs check-in. Rejected:
   cannot take cash, and works against how the till was designed.
3. **Only pre-fill the cart on screen.** The web page puts the service in the
   cart and the shop marks the booking completed separately. Rejected: the
   deposit stays untied to the sale, the credit is client-side arithmetic,
   and the booking and the sale can disagree.

## How it behaves

### Where the button is

- Owner: on a booking in the Bookings page (`admin.bookings.tsx`).
- Staff: on the booking's own page (`staff.bookings_.$bookingId.tsx`).
- Shown for a booking whose status is `confirmed` or `in_progress` (staff can
  press Start on an appointment, which sets `in_progress`). These two are
  "open" below. Claude's call.
- It opens that role's till (`/admin/pos` or `/staff/pos`) in "booking mode"
  for that booking. A developer supporting a shop carries `shopId` as the
  till already does.

### The till in booking mode

    Point of Sale
    Taking payment for: Sam Carter, Tue 2 Dec, 10:00        [Leave booking]

    Cart
      Skin Fade (booked)                     £25.00    (cannot be removed)
      + anything the shop adds
    Subtotal                                 £25.00
    Deposit already paid                    -£12.50
    To pay now                               £12.50

    [Cash] [Card (own machine)] [Stripe QR]

- The booked service line comes from the server at the price agreed at
  booking time (`bookings.amount_pence`), attributed to the booking's staff
  member. It cannot be removed or re-priced. Its quantity is 1.
- Extras, discount and tip work as on a counter sale. Commission-bearer
  "customer" adds the service fee as it does today.
- "Deposit already paid" and "To pay now" come from the server (a quote the
  till loads for the booking), so the screen and the recorded sale agree.
- "Leave booking" returns the till to an ordinary counter sale.
- If nothing is left to pay (deposit covers the total), the tender buttons are
  replaced by one "Complete booking" button.
- No em-dashes in any wording (repo rule).

### The deposit credit

A deposit is credited only when all of these hold:

- `bw_booking_state.deposit_paid_at` is set;
- the booking's deposit transaction (`bw_transactions`, type `deposit`) has
  status `captured`;
- the booking has no other pending or completed sale (the one-live-sale rule
  below), so a deposit is never credited twice.

Credit = the deposit amount. In booking mode a discount may not take the
sale's value (subtotal less discount) below the deposit: the sale is refused
with "The discount cannot take the total below the deposit already paid", so
the customer never ends up having overpaid. Claude's call.

A deposit that was refunded or is disputed earns no credit: the full price is
due, and the screen says why ("The deposit was refunded" / "The deposit is
disputed with the customer's bank"). This is Claude's call, not the owner's.

### What is recorded

One sale (`sales` row) with `booking_id` set:

- `total_pence` is the whole customer total (service, extras, tip, less
  discount, plus the fee when the customer bears it), as for any sale.
- A new column `sales.deposit_credit_pence` (integer pence, default 0) holds
  the credit. It is added by migration 057 and expected by the booking
  worker's schema check; `schema.sql` has no `sales` table, so it is not
  there.
- The tender transaction (`bw_transactions`, type `sale`) is for the amount
  taken now: `total_pence - deposit_credit_pence`. When that is 0 there is no
  tender transaction, and `tender_type` is recorded as `cash`.
- The commission ledger row covers the whole sale, as today.
- Stock, back-bar consumption and audit work as for any till sale. The audit
  entry is the existing `pos.sale`, with the booking id in its details.

When the sale completes (see below), in the same database batch or webhook
step:

- the booking's status goes to `completed`, guarded so only an open booking
  (`confirmed` or `in_progress`) flips;
- the deposit transaction is NOT given the sale's id. The sale and the deposit
  are tied through `sales.booking_id` and `sales.deposit_credit_pence`. The
  deposit transaction stays a booking-only row, so the webhook keeps treating
  a later refund or dispute of the deposit charge as a deposit event (see
  "After completion" below). This differs from the old checkout on purpose.
  Claude's call;
- `bookings.amount_pence` and `commission_pence` are updated to the sale's
  total and commission, and `bw_booking_state.total_amount_pence` and
  `completed_at` are stamped, as the old checkout does;
- the customer's review-request email follows the same rule as "Mark as
  completed" (sent unless the shop switched review requests off).

### When the sale completes

- **Cash / own card machine:** immediately. The sale is `completed` and the
  booking flips in the same batch.
- **Stripe QR:** the sale is `pending` and the booking stays `confirmed` until
  `payment_intent.succeeded` arrives; the webhook's existing sale settlement
  then also flips the booking. If the QR page expires or the cashier voids
  the unpaid sale, the sale is voided as today, the booking stays open, and
  Take payment can be pressed again.
- **A QR payment that lands on a booking that is no longer open.** The QR page
  stays payable for up to 31 minutes. In that time the booking can be
  cancelled (perhaps with the deposit refunded), marked completed by hand, or
  swept to `no_show` at day close. If the payment then arrives, the sale is
  treated like a payment on a voided sale: the sale is voided, its stock put
  back, and the QR payment refunded in full, using the existing
  owed-refund pattern (`refundOwedSale`). The booking and its deposit are
  left exactly as the other action set them. Nothing is blocked while a QR
  sale is pending. Claude's call.
- **Nothing to pay:** immediately, as for cash.

Only one live sale per booking: Take payment is refused while the booking
already has a pending or completed sale, and when the booking is not open.
For cash, own card machine and nothing-to-pay, the booking flip is the guard
against a double submit, as in the old checkout (claim first, revert on
failure). For Stripe QR, where the booking does not flip until payment, the
guard is the one-live-sale check, made atomic with the sale's insert.

### Commission

- The ledger records commission on the whole sale.
- Stripe QR balance: the Stripe application fee is the commission still
  uncollected, that is the sale's commission less the fee Stripe already took
  on the deposit (`bw_booking_state.deposit_application_fee_pence`), never
  more than the amount charged. The ledger row is `pending` until the payment
  settles, then `transferred`.
- Cash / own card machine: the ledger row stays `pending` (owed, collected
  out of band), the existing rule for record-only sales.

### Day totals

Figures that say how much money was taken, by tender (the Sales page summary
in `salesSummary.ts`, and any by-tender figure at day close), count
`total_pence - deposit_credit_pence` for a booking sale. The deposit was taken
earlier through Stripe and is shown on the sale as "Deposit already paid",
not added to today's cash or card figure.

Figures that say how much was sold (the day-close revenue summary, which sums
line totals) stay whole: the service was delivered that day. Claude's call.

### Voids and refunds

- A pending (unpaid QR) booking sale can be voided, as above.
- A completed booking sale cannot be voided. This already holds for Stripe
  sales; for a cash or own-card booking sale it is a new refusal ("This sale
  completed a booking. Refund it instead."), so a booking is never left
  completed with a voided sale.
- A till refund on a booking sale gives back at most what was paid at the
  till, in the same sale-value terms `refunded_pence` uses today (tip and
  customer fee excluded). The deposit counts against the service part of the
  sale first, and any remainder against its products. Services and products
  are each refundable up to what was paid for them at the till,
  independently and in any order. The commission handed back follows the
  amounts refunded. Claude's call.

### After completion: the deposit charge is refunded or disputed

Refunding the deposit part from the app is out of scope; it is done in the
Stripe dashboard. When `charge.refunded` or `charge.dispute.created` arrives
for the deposit's PaymentIntent on a booking that has a booking sale:

- the deposit transaction is marked `refunded` / `disputed`, as today;
- the sale's status, its `refunded_pence` and its commission ledger row are
  NOT changed. The webhook's booking-path ledger update must therefore skip
  ledger rows that belong to a sale (`sale_id` set);
- the sale's detail shows "Deposit refunded" or "Deposit disputed" in place
  of "Deposit already paid".

Known limits, accepted for this version:

- The ledger still shows commission on the deposit part after such a refund.
  Stripe returns its application fee itself; the ledger is not adjusted.
  Claude's call.
- When the QR fee cap binds (the commission rate rose since the deposit, or a
  fee-less deposit covers nearly the whole price), the commission record
  shows the whole commission as collected, though Stripe collected less.
- Mixing a Stripe-dashboard refund of the balance with till refunds on a sale
  that has products can hand back slightly more commission than the pure
  till route. A full dashboard refund of the balance marks the whole sale
  refunded, though the deposit is kept.
- A dispute that arrives before the QR payment leaves the booking open with a
  disputed sale, and Take payment is refused for it.
- A partial deposit refund in the Stripe dashboard is treated as a full one.
- A booking whose deposit record is inconsistent is refused with "This
  booking's deposit record needs checking before payment can be taken."

A refund or dispute of the balance charge (the QR payment) is the sale's own
charge and is handled as for any Stripe till sale. A Stripe-dashboard refund
of it counts at most the till's part of the sale as refunded, as a till
refund does.

### "Mark as completed"

Stays on both pages. Its confirmation wording changes to say that this only
changes the status, records no payment, and that Take payment is the way to
record the balance. For a booking with a creditable deposit the dialog names
the deposit amount and says the balance will not be recorded.

## Decisions made while building

Settled during the build and its review (2026-11-30). Claude's calls unless
the owner says otherwise.

- **A deposit counted in a sale is not refunded through the app.** Once a
  booking sale that credited the deposit has completed (or was later refunded
  or disputed), a refund request for the deposit, and a refund of it when the
  booking is cancelled, are refused with "This deposit was counted in a sale.
  Refund the sale from the Sales page, or refund the deposit in the Stripe
  dashboard." The Bookings pages stop offering it. A QR payment still waiting
  has not counted the deposit yet: refunding the deposit then leaves the
  booking unable to complete, so a payment that lands later is voided and
  refunded, as above.
- **Staff may cancel an unpaid QR payment for a booking.** Staff can void a
  sale only when it is a pending Stripe QR sale tied to a booking; every
  other void stays the owner's. When Take payment is refused because such a
  sale is waiting, the till says "A QR payment for this booking is still
  waiting." and offers "Cancel the unpaid QR payment", which voids it and
  opens the till for the booking again.
- **A zero platform fee is not sent to Stripe.** When the commission still
  uncollected is 0 (a balance that is only a tip, say), the QR payment
  carries no application fee rather than a fee of 0.
- **The Sales page shows the amount taken at the till**, with a "plus
  deposit" note on a booking sale, and the refund panel's figures (what each
  part can still refund) come from the server, not from arithmetic in the
  page.

## Constraints

- Money is integer pence; commission goes through the single rounding path
  (`computeCommission` / `calculateCommissionPence`).
- All DDL is a migration in `apps/worker/src/db/migrations/` plus the
  refreshed chain snapshot (and `schema.sql` where it holds the table; it has
  no `sales` table); the booking worker's schema assert is updated to expect
  the new column.
- The website talks to the API worker only; the API worker forwards to the
  booking worker over the `BOOKING` binding, as the existing sales proxy does.
- Shop-scoped queries carry `shop_id`. Prepared statements only.
- New routes are registered in the audit route registries.
- Stripe is the sandbox throughout; E2E targets staging only.

## Testing

- Booking worker (vitest): credit rules (paid, refunded, disputed, already
  tied, legacy hold refused); each tender; nothing-to-pay; QR settle flips the
  booking; QR expiry leaves the booking open; a QR payment landing on a
  booking that is no longer open is voided and refunded; a deposit refund or
  dispute after completion leaves the sale and its ledger untouched;
  double submit; application-fee arithmetic; void refusal; refund cap.
- Website (vitest): the quote drives the cart totals; the booked line cannot
  be removed; the wording of both buttons and the dialog.
- E2E on staging (full tier): a deposit booking (staging fixture), Take
  payment by cash, booking shows completed, sale shows on the Sales page with
  the deposit line. The new spec is added to the workflow's FULL list.
- Sandbox check by hand afterwards: Take payment by Stripe QR with the test
  card on staging.

## Left to the builder

- The exact shape of the quote endpoint and how booking mode is carried in
  the till's URL.
- Whether the booking flip for QR settlement lives in the webhook's sale
  settlement function or beside it.
- Component structure and copy details within the wording rules above.
- How the review-request email is triggered from the booking worker, so long
  as the behaviour matches "Mark as completed".
