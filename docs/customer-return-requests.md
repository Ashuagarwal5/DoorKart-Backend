# Customer return requests

Signed-in customers can ask, from the app, to return items of a delivered and fully paid order for a refund.
A request only opens a return case for the shop to review. It never moves stock or money by itself: the shop
approves (possibly less), collects the items, inspects, restocks and refunds through the same staff steps as
every other case (`docs/returns-refunds-v1.md`).

Choices approved for this phase: A, delivered, fully paid, signed-in orders within 7 days of delivery, with the
window configurable and an Off switch. B, return for a refund only; refund-only requests stay with staff. C, no
photos. D, a Returnable / Not returnable setting per product, copied onto each order line at purchase. E,
customers can withdraw until the shop decides (status WITHDRAWN). F, a customer-facing rejection reason, kept
apart from the private staff note. G, admin sidebar count, customer-request filter, labels and reason display.

## How it works

**Customer (app).** On a delivered order, the order screen has a **Returns** section:

- "Returns are open until 25 Dec 2026" and **Return items**, while a request can be sent.
- Every case on the order (also cases the shop opened), with its progress in plain words: waiting for the
  shop, approved, pickup planned (day and time), picked up, refund paid, not accepted (with the shop's reason),
  withdrawn, completed. **Withdraw request** while the shop has not decided.
- Why a request cannot be sent (window closed, returns off, nothing left to return, not yet paid), and a link
  to Help & Support to call the shop.

The **Return items** screen lists the order's lines with how many units can still be returned, a reason
(damaged or broken, wrong item, not as described, no longer needed, something else), optional details
(required for "something else", plain text, no links), the refund the server works out for the choice, and
three steps of what happens next. Nothing is stored on the phone. A lost answer is retried with the same retry
key, so a request is never sent twice.

**Shop (admin panel).**

- The sidebar's Returns pill shows the number of customer requests waiting for a decision (solid blue). When
  there are none, it shows the open cases as before.
- Returns page: a banner "N return requests from customers wait for your review — Show them"; an **Opened
  by** filter (customer / shop); a **Withdrawn** status; "Requested by customer" badges; the customer's reason
  and words in the Reason column.
- Order page: the case shows the customer's reason and details, and whether the amount includes the delivery
  charge. History marks the customer's own steps ("Requested by the customer in the app", "Withdrawn by the
  customer in the app").
- **Reject** has an optional *Reason shown to the customer* (with ready-made reasons), separate from the
  required *Why is it rejected? (staff only)* note.
- Settings → **Returns**: *Customers can request returns in the app* (on) and *Return window after delivery
  (days)* (7, from 1 to 60).
- Product form → **Returns**: *Returnable* / *Not returnable* (new products are returnable).

## Rules

**Who and when.** The order must belong to the signed-in account (other accounts and guest orders get "not
found"), be delivered with a delivery time, be COD, and be fully paid (payment COLLECTED and the amount paid at
least the order total). Requests are open until the end of the shop day (IST) that is *window* days after the
day of delivery: delivered on 10 Dec with 7 days, open until 17 Dec 23:59 IST. Turning requests off stops new
ones only.

**What.** Only lines bought as returnable (`OrderItem.isReturnable`, copied from the product when the order
was placed; lines from before this change count as returnable). Changing a product later never changes past
orders. Staff can still open a case for any line.

**One open case per order** (REQUESTED or APPROVED), whoever opened it, as before (partial unique index
`ReturnCase_one_open_per_order`). After a case closes, the remaining units can be returned in a later case.
Units count as returned while their case is not REJECTED or WITHDRAWN; an inspected case counts what came back.
Rejected and withdrawn requests free their units at once.

**Daily limit.** 10 new requests per account a day (`PostgresRateLimitStore`, limiter `returns:account`). Only
requests that open a case count: retries, refusals and validation errors do not.

## The amount

Worked out only on the server (`src/modules/returns/refund-amounts.ts`), in integer paise, from the order's
purchase snapshot; the app never sends an amount and strict schemas refuse one.

1. Each line is worth its line total minus its share of the order discount. The discount is split in proportion
   to line totals; leftover paise go to the largest remainders, so the shares add up exactly. (Coupons do not
   exist yet, so the discount is 0 today; the rule is ready for them.)
2. Units are valued cumulatively: units *[from, from + n)* of a line are worth *value(from + n) − value(from)*,
   where *value(all units)* is the line's whole net amount. However the units are split over cases, they add up
   to the line, never more.
3. The delivery charge is added only by the request that brings back every remaining unit of the order, and
   only if no earlier case (not rejected or withdrawn) already refunded it. The case records it in
   `deliveryRefundPaise`, so it is never refunded twice.
4. The total is capped at what the customer paid minus refunds already paid or approved on the order.
5. A request worth nothing (everything already refunded) is refused with NOTHING_TO_REFUND.

The shop can approve less (APPROVE), and lower the refund at inspection (RECEIVE), as with any case. Staff
cases keep their manually entered amounts; for those, `deliveryRefundPaise` stays 0 (see Limits).

## API (customer)

All under `/api/v1/account`, bearer token, `Cache-Control: no-store`:

- `GET /orders/:orderNumber/returns` → `{ orderNumber, eligibility: { canRequest, blockedReason, message,
  windowDays, lastDay, closesAt, items[] }, cases[] }`. `blockedReason` is RETURNS_OFF, NOT_DELIVERED, NOT_PAID,
  WINDOW_CLOSED, RETURN_OPEN or NOTHING_RETURNABLE.
- `POST /orders/:orderNumber/returns/quote` `{ items: [{ orderItemId, quantity }] }` → `{ itemsPaise,
  deliveryPaise, refundPaise, limitedByPaid }`. Changes nothing.
- `POST /orders/:orderNumber/returns` `{ clientRequestId (UUID), items, reason, details? }` → 201 with the case;
  200 and `Idempotent-Replayed: true` for the same request again; IDEMPOTENCY_CONFLICT for the same key with
  other contents. Errors: RETURN_NOT_ELIGIBLE (422, `details.reason`), RETURN_ALREADY_OPEN (409),
  ITEM_NOT_RETURNABLE (422), RETURN_NOT_ALLOWED (422, quantities), NOTHING_TO_REFUND (422), TOO_MANY_REQUESTS (429).
- `POST /orders/:orderNumber/returns/:caseId/withdraw` `{ requestId (UUID) }` → the case, WITHDRAWN. Only the
  customer's own request, only while REQUESTED (RETURN_CANNOT_BE_WITHDRAWN otherwise); a retry with the same
  key returns the same result.

The customer's view of a case (`toCustomerCase`) carries the status, items, amounts asked, approved and paid,
pickup day and time, the customer-facing rejection reason and whether it can be withdrawn. It never carries
staff names, staff notes, a shop case's internal reason, payout references, rider details, history, retry keys
or fingerprints. Swagger (`/docs`) documents all four routes.

**Admin additions:** list filter `requestedBy=CUSTOMER|SHOP` and `status=WITHDRAWN`; summary `withdrawn` and
`customerRequests`; dashboard `customerReturnRequests`; REJECT accepts `customerReason` (5–300 characters,
plain text: control characters and runs of spaces are tidied, `<`, `>`, `{{`, `}}` and web links refused);
products accept `isReturnable`; orders filter `returnStatus=WITHDRAWN`.

## Concurrency and safety

Every change to a case locks the order row first (`SELECT … FOR UPDATE`), the lock staff steps already take:
a customer request, a staff-opened case, a withdrawal and an approval on one order happen one after another.
Under the lock the server re-checks the retry key, eligibility, the open case, quantities and the money. The
database backs this up: the partial unique index (one open case), the unique `clientRequestId`, the unique
`(caseId, requestId)` of history entries, and CHECK constraints. Submitting, retrying or withdrawing never
touches stock, payments or refunds.

## Notifications

- RETURN_REQUESTED is the customer's confirmation for their own request (as for a shop-opened case), once per
  case; a retry does not send it again.
- RETURN_REJECTED can use the new variable `{return_rejection_reason}` (empty when none was given). Staff notes
  are never variables.
- Withdrawing sends nothing (the customer did it themselves).
- Suggested texts for new templates were updated; templates already saved are unchanged.

## Migration `20261218150000_customer_return_requests`

Additive; no existing row changes meaning:

- `Product.isReturnable` and `OrderItem.isReturnable`, BOOLEAN NOT NULL DEFAULT true (every existing product
  and order line becomes returnable).
- `ReturnCaseStatus` gains WITHDRAWN. New enums `ReturnRequester` (SHOP, CUSTOMER), `ReturnCustomerReason`,
  `ReturnEventActor` (STAFF, CUSTOMER).
- `ReturnCase`: `requestedBy` (default SHOP), `requestedByAccountId` (FK to Account, ON DELETE SET NULL, so
  deleting an account keeps the shop's case), `customerReason`, `customerDetails`, `customerRejectionReason`,
  `withdrawnAt`, `deliveryRefundPaise` (default 0), two indexes, and CHECK `ReturnCase_customer_check`
  (customer cases have a reason, shop cases none; only customer cases can be WITHDRAWN and then have a time; a
  customer-facing rejection reason only on REJECTED; delivery part within the amount). The checks compare the
  status as text because a new enum value cannot be used in the transaction that adds it.
- `ReturnCaseEvent`: `actor` (default STAFF); `adminId` becomes nullable, with CHECK `actor = STAFF ⇔ adminId
  present`; the action check allows WITHDRAW.

## Backup before applying

Taken 2026-12-18 16:58 with the database stopped: a copy of `Backend/.pgdata` in
`C:\Ashu\projects\BuyNest-backups\before-customer-return-requests-2026-12-18` (1545 files, 71,274,856 bytes,
every file's SHA-256 identical to the source), with `RESTORE.txt`. There is no `pg_dump` on this machine.

## Applying

Development database only: `npx prisma migrate deploy --config prisma7.config.ts` with the dev database
running (`npm run db:dev`). Applied on 2026-12-18; afterwards `prisma migrate diff` against the schema reported
no difference, and the data was intact (26 orders, 3 return cases now marked SHOP, 10 history entries marked
STAFF, 317 products and 34 order lines returnable). No production migration is part of this work.

## Rollback

- **Code only** (keep the data): go back to the previous `main` commits in the three repositories. The new
  columns stay; the old code never reads them, and everything it writes gets their defaults (a shop case, a
  staff history entry, a returnable order line), which the new checks accept. One thing must be done first:
  the old code's Prisma client does not know the status WITHDRAWN and fails to read such a case, so close
  withdrawn requests as rejected (development database; repeat on any database the new code ran on):
  `UPDATE "ReturnCase" SET "status" = 'REJECTED', "rejectedAt" = COALESCE("withdrawnAt", now()), "withdrawnAt" = NULL WHERE "status" = 'WITHDRAWN';`
  Their units stay free either way. Customer history entries have no `adminId`; the old panel shows their name
  (the customer's) as it shows any entry. Customers can no longer send requests once the old code runs.
- **Database** (development): restore the backup as described in its `RESTORE.txt` (stop the backend and
  `db:dev`, keep the current `.pgdata` aside, copy the backup back). Anything recorded after 16:58 on
  2026-12-18 is lost.
- **Reverse migration** (if ever needed instead of a restore): drop the two CHECK constraints added here,
  restore the previous `ReturnCaseEvent_action_check`, map WITHDRAWN as above, drop the new columns, indexes and
  FK, `ALTER COLUMN "adminId" SET NOT NULL` only after giving customer entries an admin id, and drop the three
  new enums. PostgreSQL cannot remove a value from an enum: the `ReturnCaseStatus` type would have to be
  recreated. Prefer the restore.

## Limits

- Staff-opened cases keep manual amounts; their `deliveryRefundPaise` is 0, so a later customer request does
  not know whether staff already refunded the delivery charge inside a manual amount. The cap at "paid minus
  refunded" still holds, and the shop approves the final amount.
- An earlier refund-only (goodwill) case lowers the ceiling for later requests but is not attributed to items.
- The window is read when a request is sent; changing the setting applies to every order from then on.
- The daily limit window is a rolling 24 hours from the first counted request, not a calendar day.
- No photos (choice C). No customer-side refund-only requests (choice B).
- The app cannot sign in on web (no secure store), so the new screens were checked by typecheck, lint and logic
  tests only, not on a device yet.

## Still to check: customer app on an Android device

Pending for future development testing, on the next Android development build (not a store build), with the
backend running and an order delivered and marked paid in the admin panel:

1. Open the delivered order: the **Returns** section shows "Returns are open until …" and **Return items**.
   Pull down to refresh: the order and the returns both refresh.
2. Return items: choose quantities (the +/− stops at what can be returned; a not-returnable product shows
   "cannot be returned from the app"), pick a reason, and watch the refund update after a short pause. Choose
   "Something else" without details: the app asks for them. Type a web link in the details: the server's
   message "Leave out web links" is shown.
3. Send the request: the confirmation shows the reference and amount; **Back to the order** shows the case as
   "Waiting for the shop", and a "Return request received" notification arrives if that template is set up.
4. Turn on flight mode, send another request on a second order, turn it off and tap **Try again**: exactly one
   case is opened (check the admin Returns page).
5. **Withdraw request** → confirm: the case shows "Withdrawn" and **Return items** is offered again.
6. In the admin panel reject a request with a reason for the customer: the app shows "Not accepted" with that
   reason, and the "Return rejected" notification shows it if the template uses `{return_rejection_reason}`;
   the staff note appears nowhere in the app.
7. Approve, plan a pickup, pick up with a refund at the door: the app shows the pickup day and time, then
   "Refund paid".
8. Settings → Returns off: the order shows "Returns cannot be requested in the app right now" and no button.
9. Sign out on the return screen and on the order screen: nothing about returns stays on the phone, and
   signing in as another customer does not show the first customer's returns.
10. TalkBack: the reason choices read as radio buttons, quantities as "Increase/Decrease quantity", and the
    case status badge is read with the case.
