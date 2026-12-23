# Riders, payments and cash control — V1

## Scope and roles

- **SUPER_ADMIN** and **ADMIN** run the shop: assign riders, record payments, receive cash handovers and see every report.
- Only a **SUPER_ADMIN** reverses a payment, corrects a rider's cash balance, reopens a delivery or undoes a cash collection.
- A **RIDER** is a staff account with email and password. A rider sees and acts on **only their own** deliveries and pickups. Every other admin route answers 403 to them, and any task that is not theirs answers 404 ("not on your list").

Deactivating a rider ends all of their sessions at once. It is refused while they still have open deliveries or pickups (move them first) or hold cash (record the handover, or correct the balance, first).

Not in V1: salaries, live GPS, route planning, customer tracking of the rider, online payment gateways, and the dedicated rider app itself. The rider API below is ready for that app.

## Payments (prepaid, part-paid and cash on delivery)

Every rupee for an order is a permanent `OrderPayment` row; a database trigger refuses edits and deletes. `Order.amountPaidPaise` is the running total. Payment status becomes COLLECTED exactly when the paid amount reaches the order total.

- **Received:** an advance, part of the total, or the rest. Methods are Cash, UPI, Bank transfer, Card and Other, all recorded by the shop; there is no gateway. Cash taken by a rider names that rider (`collectedByRiderId`, cash only).
- **Refunded (advance):** money given back before delivery, with a reason. This is allowed while the order is not delivered, including after a failed delivery. A delivered order is refunded through a return case instead.
- **Reversed:** a mistake cancelled by a correcting row (SUPER_ADMIN, with a reason). Nothing is deleted. Reversing cash a rider collected also takes it off that rider's balance.

Order rules that depend on money:

- **Cancelling** an order that has money on it is refused until that money is refunded.
- **A failed delivery** is refused if money was taken **on this delivery trip** (since the order last went out), because cash at the door means the customer had the goods. The fix is to undo or reverse it first. Money paid **before** the order went out (prepaid) does not block a failed delivery, so a prepaid order can fail and go out again.
- A failed delivery always needs a reason (at least 5 characters). So does a missed pickup.

## Riders and assignment

An order in PLACED, CONFIRMED, PACKED or OUT_FOR_DELIVERY can be given to an active rider, moved to another rider, or taken back. A return pickup can be given to a rider when it is scheduled.

- Moving work away from a rider needs a reason.
- Every change is a permanent `RiderAssignment` row: who gave it, from whom, to whom, why and when.
- Several orders can be assigned at once, all or nothing.

## The rider cash ledger

Each rider's cash is a list of permanent `RiderCashEntry` rows, with signs enforced by the database:

| Entry | Amount | Written when |
|---|---|---|
| COD_COLLECTED | + | a cash payment names the rider |
| REFUND_PAID | − | the rider hands a cash refund to a customer (at the door, or paid later) |
| HANDOVER | − | the shop receives cash from the rider (ADMIN or SUPER_ADMIN) |
| CORRECTION | ± | a SUPER_ADMIN fixes the balance (reason required), or a rider's cash payment is reversed |

**Cash in hand** is the sum of the rider's entries. A handover can never be more than the rider holds. A negative balance means the rider paid out more than they collected, for example a refund from their own pocket, so the shop owes them that amount.

A door refund comes out of the assigned rider's cash only when that rider is the one recorded as going. If the step names someone else, the cash is the shop's.

## Daily reconciliation and exports

- **Daily cash** (one IST shop day):
  - money received by method, net of advance refunds and reversals;
  - cash taken at the counter and cash collected by riders, shown separately;
  - cash handed in by riders;
  - cash refunds paid by the shop and by riders;
  - cash into the shop's drawer (counter + handed in − shop cash refunds);
  - each rider's opening balance, movements and closing balance, carried from day to day.
- **Rider history** (a period of at most one year):
  - deliveries, including why each failed one failed;
  - pickups;
  - moves to or from the rider;
  - every cash entry, with opening and closing balances.

Both download as Excel files built from the same report functions as the screens, so the figures always match. The files are written by `src/lib/xlsx.ts`, a small built-in writer with no third-party dependency. Text goes in as plain inline strings, never formulas.

## API

Shop (`/api/v1/admin`, cookie sign-in, ADMIN or SUPER_ADMIN):

- `POST /orders/:id/payments`, `POST /orders/:id/payments/refund-advance`, `POST /orders/:id/payments/:paymentId/reverse` (SUPER_ADMIN only)
- `PATCH /orders/:id/payment`: "mark cash collected" for the rest of the total. It takes an optional `collectedByRiderId`.
- `POST /orders/:id/rider`, `POST /orders/assign-rider`, `POST /returns/:id/pickup-rider`
- `GET /riders`, `GET /riders/:id`, `GET /riders/:id/ledger`, `GET /riders/:id/history?from&to`, `GET /riders/:id/history/export`
- `POST /riders/:id/handovers`, `POST /riders/:id/corrections` (SUPER_ADMIN only)
- `GET /riders/:id/settlements`, `GET /riders/:id/settlements/:reportId`, `POST /riders/:id/settlements`: money updates a
  rider's phone could not record, closed by the shop ("no money moved" is SUPER_ADMIN only; see `docs/rider-app.md`)
- `GET /cash/daily?date`, `GET /cash/daily/export?date`

Rider, about themselves only. The panel's My day uses `/api/v1/admin/rider/*` with the cookie. The rider app uses `/api/v1/rider/*` with `Authorization: Bearer <token>`:

- `POST /api/v1/rider/auth/login` with `{ email, password }` returns `{ token, expiresAt, rider, api: { version } }`. It only signs in rider accounts; a shop account gets the same answer as a wrong password. It shares the panel's sign-in attempt limits.
- `POST /auth/logout`, `GET /auth/me` (`{ rider, api: { version } }`)
- `GET /today`: the rider's open deliveries and pickups, with `cashInHandPaise`. Every task carries its `attemptKey`; every delivery a yes/no `cashRisk` (the shop flagged the customer RISKY_COD or BLOCKED; never which flag, never its note). Every delivery, and the `order` of every pickup, carries a yes/no `pinPincodeMismatch` (the customer's map pin and typed pincode differ; never the pin's own pincode).
- `GET /cash`, `GET /ledger`
- `GET /history?from&to&page&limit`: the rider's own finished work (delivered, failed, picked up, missed, moved away) and cash, over at most 31 IST shop days, paged.
- `GET /operations/:requestId`: whether one of the rider's own requests went through, by its request key.
- `POST /reports` (rider app only): sends a refused money update to the shop.
- `POST /orders/:id/start` with `{ requestId, attemptKey }`: a packed order goes out for delivery.
- `POST /orders/:id/delivered` with `{ requestId, attemptKey, cashCollectedPaise }`. The delivery and the cash are saved together. Less than the amount due is allowed; more is refused.
- `POST /orders/:id/failed` with `{ requestId, attemptKey, reason }`.
- `POST /pickups/:id/picked-up` with `{ requestId, attemptKey, receiptNumber?, note? }`. The receipt number is required when the refund is paid at the door.
- `POST /pickups/:id/missed` with `{ requestId, attemptKey, reason }`.

On `/api/v1/rider` both keys are required on every action. My day (`/api/v1/admin/rider`) runs the same handlers and may leave them out (pages opened before they existed keep working); it sends them too. Details of the keys, answers and recovery: `docs/rider-app.md`.

The token is stored only as a hash, checked on every request, and ends at once on sign-out or deactivation. Cookies are never read on `/api/v1/rider`.

## Retries and concurrency

Every money action carries a `requestId` (UUID). Retrying with the same id and the same details returns the original result. The same id with other details is refused with `IDEMPOTENCY_CONFLICT`. After a timeout, retry with the same id: **never hand over or record cash twice**.

- Payments, refunds and reversals lock the order row.
- Ledger writes and handovers lock the rider row; deactivation takes the same lock, so neither can pass the other.
- A rider's actions lock the order and re-check, under that lock, that it is still theirs.
- Every rider action is checked first by its request key (a repeat answers REPLAYED; the same key with other content is refused) and then by its attempt key (an action made against an earlier state of the task is refused with `TASK_CHANGED`). Order actions keep their key and fingerprint on the status-history row they write (`OrderStatusHistory.requestId` / `requestFingerprint`); pickups on their return-case event. See `docs/rider-app.md`.
- Without keys (older My day pages), "delivered" and "failed" retries by the same rider return the current state instead of failing, as before.
