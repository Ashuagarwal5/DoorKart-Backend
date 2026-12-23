# Rider app: backend contract (Phase 1)

The DoorKart Rider app (`App/DoorKartRider`) uses the rider API at `/api/v1/rider` with a bearer token.
Phase 1 made that API safe for a phone on a weak connection: every action can be repeated without doing it twice,
and an action made against an earlier state of a delivery or pickup can never land on a newer one. The admin
panel's My day runs the same handlers at `/api/v1/admin/rider` and gets the same protection.

Business rules, roles, the cash ledger and the rest of the rider API: `docs/riders-cash-v1.md`.

## Request keys

Every rider action carries a request key, `requestId`: a UUID the app creates when the rider confirms the
action and keeps until the answer is known.

- **The same key with the same content** answers REPLAYED, with the header `Idempotent-Replayed: true`. The
  answer carries the time the action was first done (`appliedAt`) and the task as it is now. Nothing is done
  again: no second payment, no second refund, no second status change.
- **The same key with other content** is refused with `409 IDEMPOTENCY_CONFLICT`.
- **A repeat is recognised by its key**, even after the task has moved on (sent out again, reopened, moved to
  another rider). If the task is no longer the rider's, the answer confirms the action and leaves out the task
  (`order` / `pickup` and `attemptKey` are null).

Where the key is kept:

| Action | Where its key lives |
|---|---|
| Start, Delivered, Couldn't deliver | `OrderStatusHistory.requestId` (`rider:<uuid>`) and `requestFingerprint` on the status-history row the action writes (Phase 1 migration). Delivered with cash also keeps its payment key `rider-delivered:<uuid>`. |
| Picked up, Couldn't pick up | The return-case event of the step, unique per (case, request key), with its fingerprint (as before). |

The fingerprint is a SHA-256 of what the action asked for: the action, the order, the rider and the body (cash
for Delivered, reason for Couldn't deliver). The attempt key is a precondition, not content, so it is not part of
it.

## Attempt keys

Every task in `/today` carries `attemptKey`, and every action's answer carries the task's new one. The app sends
it back with the next action on that task. If the task has changed since, the action is refused with
`409 TASK_CHANGED`, with `details: { attemptKey, orderStatus }` (or `goodsStage` for pickups), and nothing changes.

An attempt key is `a1.` followed by 32 hex characters (opaque to clients). It is computed from:

- **Delivery:** the order, its rider, and how many status-history rows, payment rows and rider-assignment rows the
  order has.
- **Pickup:** the return case, its pickup rider, how many return-case events and rider-assignment rows the case has,
  and how many payment rows its order has (a door refund depends on what the customer paid).

These rows are only ever added. Payments and assignments are protected by database triggers, and status history
and return events are only ever inserted. So each count only grows, and an earlier key can never come back.

Every change that matters adds a row:
- a status change, including a second trip and a reopened delivery;
- a payment, an advance refund, a reversal or an undone collection;
- an assignment, including moving a task away and back;
- a schedule or reschedule, a missed pickup, a pickup.

Counts are used rather than "the latest row", because row times are taken when their transaction starts and can
be out of order when two changes wait for the same order lock. Every writer of these rows locks the order first,
so the key read inside an action, under that lock, is exact.

Examples of what this stops:
- a delayed Start after the shop sent the order out, failed it or moved it;
- a "couldn't deliver" from a first trip landing on the second;
- a Delivered from before a reopened delivery or a reversed payment.

## Order of checks in every action

Inside the action's transaction, after locking the order:

1. **Request key.** If it was used before, answer REPLAYED (or `IDEMPOTENCY_CONFLICT`).
2. **Sent to the shop.** If the key has a report, answer `OPERATION_REPORTED`; it is never applied.
3. **Ownership.** The task must be the signed-in rider's; otherwise `404` ("not on your list").
4. **Attempt key.** If it differs from the current one, answer `TASK_CHANGED`.
5. **The business rules,** as before (`docs/riders-cash-v1.md`).

## Doors and compatibility

| Door | Keys | Why |
|---|---|---|
| `/api/v1/rider` (rider app, bearer token) | `requestId` and `attemptKey` required on every action (`400 VALIDATION_ERROR` otherwise) | The app is new: no older clients |
| `/api/v1/admin/rider` (My day, cookie) | Optional; checked when sent | Panel pages opened before this change keep working |

My day now sends both keys: one request key per open dialog (a retry in the same dialog is a replay), and the
attempt key from `/today`. On `TASK_CHANGED` it closes the dialog, says so and reloads the list. Without keys,
My day behaves exactly as before, including its old retry rules ("delivered" or "failed" again by the same
rider, with the same cash or reason).

## Answers

Order actions:
```
{ result: 'APPLIED' | 'REPLAYED', appliedAt, order: { id, orderNumber, orderStatus, paymentStatus,
  grandTotalPaise, amountPaidPaise, amountDuePaise } | null, attemptKey | null, cashInHandPaise }
```

Pickup steps:
```
{ result, appliedAt, pickup: { id, reference, goodsStage, refundPaid } | null, attemptKey | null, cashInHandPaise }
```

`appliedAt` is the time on the action's own history row or event, so a later replay reports exactly the same time.

## Exact recovery: `GET /operations/:requestId`

This is how the app answers "did my request go through?" when the answer was lost. It looks the key up where each
action keeps it, and only among the signed-in rider's own actions:

```
{ requestId, operationRef: '3F2B-8C1E', applied: { action, taskType, taskId, reference, appliedAt } | null,
  report: { reportedAt } | null,
  settlement: { resolution, action, taskType, taskId, reference, phoneAmountPaise, recordedAmountPaise,
    settledAt, settledByName } | null }
```

- **`action`** is START, DELIVERED, FAILED, PICKED_UP or MISSED.
- **`taskType`** is ORDER or RETURN.
- **`operationRef`** is the short code the app shows to the rider and the shop.
- **Never by matching history:** the same task and amount can occur on another trip. So the lookup does not depend
  on dates, midnight or history pages.
- **Another rider's key, or a key that did nothing,** answers `applied: null`.
- **Read-only.**
- **`report`** and **`settlement`** say whether the rider sent it to the shop and how the shop closed it. The app
  clears its record only when the task and action match. The shop's reason is not sent.
- **Older deliveries:** a delivery with cash recorded before Phase 1 is still found, by its payment key.

## Money updates the server refused: reports and settlements (Phase 3)

Some money operations never get recorded from the phone: Delivered with cash, or Picked up with a door refund, that
the server refused (the order moved to another rider, the task changed, a receipt number was used). The cash still
moved, so the shop has to look at it. Two kinds of permanent row in `RiderOperationSettlement` handle that:

- **REPORT:** the rider app's "Send to the shop", `POST /api/v1/rider/reports`. It carries the full request key, so
  nobody types one, with the task, the amount, the receipt number, the server's refusal code and the phone's own time.
- **SETTLEMENT:** the shop closing that report, `POST /api/v1/admin/riders/:id/settlements`.

**Neither ever creates or changes money.** When money moved, the shop first records it in the usual way, and the
settlement points at that record:

| Resolution | Points at | Who |
|---|---|---|
| `PAYMENT_RECORDED` | A cash payment on this order that names this rider and is not reversed | Admin, Super Admin |
| `REFUND_RECORDED` | This rider's refund entry for this return | Admin, Super Admin |
| `CORRECTION_RECORDED` | A Super Admin correction of this rider's cash, in the direction the money moved | Admin, Super Admin |
| `NO_MONEY_MOVED` | Nothing | Super Admin, with their password |

- **Once each:** one report per rider and key, one settlement per report, and each payment or cash entry closes one
  update (unique indexes, under the order and rider locks). A second try answers `409 OPERATION_ALREADY_SETTLED`; a
  record that does not fit, `422 SETTLEMENT_NOT_ALLOWED`.
- **Both amounts are kept,** the phone's and the recorded one, so a difference stays visible.
- **A later reversal** of the linked payment does not reopen the settlement; the list shows `paymentReversed`.
- **Cash already recorded at the counter** (without naming the rider) is closed as "no money moved", with the reason.
- **Only for tasks that are or were the rider's;** any other answers 404. Only the app's door has `/reports`.
- **A lost phone** has nothing to settle: its updates are gone with it, and the daily cash page shows the gap.

**A reported key is never applied.** Otherwise the same cash could be counted twice: once by the shop, and once by a
late request from the phone. The attempt key does not cover it, because a report and a "no money moved" settlement add
no row it counts. So:

- **Every rider action,** under the order lock and right after the replay check, refuses a key with a report:
  `409 OPERATION_REPORTED` (`rider-request-keys.ts`). Every settlement has a report, so that one check covers both.
- **Reporting takes the same order lock** and first looks for the key where the actions keep it. If the update went
  through after all, nothing is written and the answer is `ALREADY_APPLIED`.
- **On the phone:** the app never sends on its own a reminder that was not sent, or an operation waiting under
  "Needs the shop" (plan sections 4.2 and 4.4). The server rule above guarantees it, whatever the phone does.

## How the app uses this (`App/DoorKartRider/src/features/operations`)

- **Saves an update first, then sends it,** and repeats the identical request until there is a definite answer: about
  2 s, 10 s, 30 s, 2 min and 5 min after the first try, then only when the rider asks, returns to the app or gets
  signal back. Those checks use the lookup first.
- **Only a 4xx in the API's own error format is a no.** A 5xx, 401, 403, 429, an unknown address or no answer leaves
  the update waiting.
- **After an answer** the app shows the task from it (status, new attempt key, cash in hand) until `/today` is loaded
  again.
- **Reports** only updates with cash that were refused, and only when the rider taps "Send to the shop".
- Its storage, sender and parsers are tested in `tests/rider-app-storage.test.ts`, `rider-app-operations.test.ts` and,
  against this API, `rider-app-actions.test.ts`.

## The rider's history: `GET /history`

- **Query:**
  - `from` and `to` are IST shop days. Today is the default; with only one of them, the period is that day.
  - From <= to <= today, and at most 31 days.
  - `page` and `limit`: 25 per page by default, at most 100.
  - Any other filter is refused.
- **Answer:** `{ from, to, cash: { openingPaise, collectedPaise, refundsPaidPaise, handedOverPaise,
  correctionsPaise, closingPaise }, events: { items, pagination } }`, newest first.
- **Each event:**
  - `type` is DELIVERED, DELIVERY_FAILED, PICKED_UP, PICKUP_MISSED or MOVED_AWAY.
  - `at`, `orderNumber`, `returnReference`, `customerName`, `area`.
  - `cashPaise`: cash this rider took or handed back for that task in the period.
  - `reason`: only the rider's own words for their failed or missed tasks.
  - `recordedBy` is YOU or SHOP.
- **Never included:** phone numbers, addresses, staff or other riders' names, why a task was moved, staff notes or
  customer flags.
- **Display only:** recovery uses the lookup above, never this.

## Cash-risk flag

- **`cashRisk`:** `/today` deliveries carry `cashRisk: true` when the shop flagged the customer RISKY_COD ("only a
  warning for you and your riders") or BLOCKED ("cannot place new orders; orders already placed carry on").
- **One instruction for both:** neither flag needs a different delivery procedure, so one rider-safe instruction
  covers both: "Cash risk: collect the cash before handing over the goods".
- **Only when money is due:** apps show it only when `amountDuePaise > 0`. My day does.
- **Never sent:** which flag it is and the shop's private note.

## Pin warning

- **`pinPincodeMismatch`:** `/today` deliveries, and the `order` of each pickup, carry `true` when the pincode the
  customer's phone read from their map pin differs from the pincode they typed. It is the value already kept on the
  order (`Order.pinPincodeMismatch`): no migration, and `api.version` stays 2.
- **What to show:** "The pin may be wrong. Call the customer before you go." above Navigate, with Call beside it.
  Navigate stays available. The rider app and My day both show it.
- **A missing field counts as no,** so the app also works with a server from before this field.
- **Never sent:** the pin's own pincode.

## API version

- **Where:** `POST /auth/login` and `GET /auth/me` return `api: { version: 3 }`.
- **Version 2 means:** request and attempt keys, exact replays, `TASK_CHANGED`, `/history` and `/operations`.
- **Version 3 adds:** `/reports`, and `report` and `settlement` in `/operations`.
- **The app sends no action** to a server below the version it needs; it shows read-only lists and points the rider
  to My day.
- **Why the check matters:** an older server would refuse the new fields anyway, because its request schemas are
  strict.

## Migration `20261219173000_rider_request_keys`

- **Adds** `OrderStatusHistory.requestId` (TEXT, nullable, unique) and `requestFingerprint` (TEXT, nullable).
- **Check `OrderStatusHistory_request_check`:**
  - both columns or neither;
  - a key is 1 to 200 characters;
  - a fingerprint is 64 lower-case hex characters.
- **Existing rows keep NULL** in both columns, and nothing else changes.
- **Development database:** applied on 2026-12-19, after a verified copy of `.pgdata`
  (`C:\Ashu\projects\BuyNest-backups\before-rider-app-phase-1-2026-12-19`, with `RESTORE.txt`).
  - Afterwards all row counts were unchanged and `prisma migrate diff` showed no drift.
  - The migration was first rehearsed on a restored copy of the Phase 0 backup, on a spare port.
- **No production migration** is part of this work.

## Migration `20261223180000_rider_operation_settlements`

- **Adds** the table `RiderOperationSettlement` and its three enums. No existing table or row changes.
- **Checks** tie each kind and resolution to the columns it needs; a trigger refuses UPDATE and DELETE.
- **Rolling back the code** keeps the table; older code never reads it. A key that was reported could then be applied
  by a late request, so close or note the open updates first.

## Deployment and rollback

- **Deploy the backend and the admin panel together** (as already required).
  - An older backend refuses My day's new fields, because its schemas are strict.
  - An older panel works with the new backend, because keys are optional on its door.
  - The rider app comes after both, and only talks to `api.version` 2 or later.
- **Code rollback** (keep the data): roll the backend and the admin panel back together.
  - The new columns stay; older code never reads them.
  - Any rider app in use switches to read-only by its version check, and riders use My day until the new backend
    is back.
- **Reverse migration** (only if the columns must go): drop the check `OrderStatusHistory_request_check`, then
  the index `OrderStatusHistory_requestId_key`, then both columns. Replays of actions done before that then fall
  back to the older rules.
- **Database restore:** follow `RESTORE.txt` in the backup folder. Anything recorded after the backup is lost.
