# DoorKart Customer Return Requests: implementation report

Branches: `feature/customer-return-requests` in DoorKart-Backend, DoorKart-Frontend and BuyNest (created from
`main` at d58f3f3, f047e61 and bf87b6c, matching GitHub). Nothing committed, pushed or deployed. The migration is
applied to the development database only, after a verified backup. How it works, the API, the migration,
rollback, limits and the pending device checks: `docs/customer-return-requests.md`.

Choices approved: A, delivered, fully paid, signed-in orders within 7 days of delivery, configurable, with an Off
switch. B, return for a refund only (refund-only stays with staff). C, no photos. D, Returnable / Not returnable
per product, kept at purchase; staff can still make exceptions. E, withdraw until the shop decides (WITHDRAWN).
F, a customer-facing rejection reason, separate from the private staff note. G, sidebar count, customer-request
filter, labels and customer reason display.

---

## 1. Change summary

**Backend.**
- The staff case code is split into a shared core (`src/modules/returns/return-cases.ts`): the order lock, money
  summary, returned units per line (rejected **and withdrawn** cases no longer hold units), item checks, opening a
  case and writing its history. Staff cases and customer requests both go through it; staff behaviour is unchanged.
- Customer API under `/api/v1/account/orders/:orderNumber/returns`: view (eligibility per line + cases), quote,
  request (UUID retry key, items, reason, details) and withdraw. Strict schemas: no amount can be sent.
- Server-side amount (`refund-amounts.ts`): purchase prices, the order discount split exactly over the lines,
  cumulative unit values across cases, the delivery charge only with the last units and only once
  (`deliveryRefundPaise`), capped at paid minus already refunded or approved. Integer paise throughout; the
  intermediate multiplications use BigInt so large amounts cannot lose precision.
- Eligibility: own order, delivered with a time, COD, fully paid, window until the end of the shop day *N* days
  after delivery (IST), setting on, no open case, something left, bought as returnable.
- Withdraw: own request, REQUESTED only, under the order lock, idempotent; frees its units at once.
- REJECT takes an optional `customerReason` (validated: 5–300 characters after tidying, no `<` `>` `{{` `}}`,
  no web links), stored apart from the staff note, shown to the customer and available to notifications as
  `{return_rejection_reason}`.
- Customer view of a case never includes staff names, staff notes, a shop case's internal reason, receipts,
  riders, history, retry keys or fingerprints.
- 10 new requests per account per day in the existing PostgreSQL rate-limit store; only requests that open a
  case count.
- Settings → Returns (on, 7 days, 1–60). Products and order lines get `isReturnable` (default true); new orders
  copy the product's value.
- RETURN_REQUESTED is the customer's confirmation (description updated); withdrawal sends nothing.
- Admin API: list filters `requestedBy` and WITHDRAWN, summary `withdrawn` / `customerRequests`, dashboard
  `customerReturnRequests`, order filter `returnStatus=WITHDRAWN`, product `isReturnable`, staff order view shows
  each line's `isReturnable`. Insights count neither rejected nor withdrawn cases as returns.
- Swagger documents the four customer routes, the new fields, a REJECT example and new error codes.

**Admin panel.**
- Sidebar Returns pill: customer requests waiting (solid), otherwise open cases as before.
- Returns page: banner with **Show them**, **Opened by** filter, **Withdrawn** status, "Requested by customer"
  badge, customer reason and words in the list.
- Order page: customer's reason and details, note when the amount includes the delivery charge, Withdrawn
  progress, "The customer was told: …", history entries marked as the customer's; Reject form with *Reason shown
  to the customer (optional)* plus ready-made reasons, and *Why is it rejected? (staff only)*. The staff form for a
  new case says when a line was bought as not returnable.
- Settings → **Returns** group with its status line. Product form → **Returns** switch.
- Orders filter "Return withdrawn by customer"; badges for withdrawn returns; suggested notification texts for
  "return requested" and "return rejected" (new templates only).

**Customer app.**
- Order screen: **Returns** section (cases in plain words, rejection reason, pickup day and time, refund paid,
  **Withdraw request** with confirmation, "Returns are open until …", **Return items**, reasons it cannot, link
  to Help). Pull-to-refresh refreshes it; it reloads when the screen comes back into view.
- New **Return items** screen (`/return-request/[id]`): quantities per line within what is left, reasons,
  details, the server's refund estimate (waits for the choice to settle), what happens next, sign-in, loading,
  error and offline states, retry with the same key after an unconfirmed answer, confirmation screen.
- New error codes with customer wording; Help gets "How do I return something?". Nothing is stored on the
  phone, so the sign-out cleanup is unchanged and still complete.

---

## 2. Files changed

### DoorKart-Backend (`Backend`), base d58f3f3

New:
- `prisma/migrations/20261218150000_customer_return_requests/migration.sql`
- `src/modules/returns/return-cases.ts` (shared case core, moved out of the staff service)
- `src/modules/returns/refund-amounts.ts`
- `src/modules/returns/customer-returns.service.ts`, `customer-returns.routes.ts`, `customer-returns.schemas.ts`,
  `customer-text.ts`
- `tests/customer-return-requests.test.ts` (32 API tests), `tests/refund-amounts.test.ts` (8),
  `tests/customer-return-app.test.ts` (12, the app's return logic)
- `docs/customer-return-requests.md`, `docs/customer-return-requests-report.md` (this report)

Modified:
- `prisma/schema.prisma`
- `src/app.ts` (CRLF kept): mounts the customer returns router before the account router; `returnRequestRateLimit` option
- `src/modules/admin/returns/returns.service.ts`, `returns.schemas.ts`
- `src/modules/admin/dashboard/admin-dashboard.module.ts`, `src/modules/admin/insights/admin-insights.module.ts`,
  `src/modules/admin/orders/admin-orders.schemas.ts`, `src/modules/admin/products/admin-products.schemas.ts`,
  `src/modules/admin/products/admin-products.service.ts`
- `src/modules/catalog/product-offers.ts` (order lines copy `isReturnable`)
- `src/modules/notifications/context.ts`, `emitters.ts`, `events.ts`, `format.ts`, `variables.ts`
- `src/modules/settings/settings.registry.ts`, `settings.service.ts`
- `src/lib/errors.ts`, `src/lib/order-cancel.ts`
- `src/docs/openapi.ts`, `docs/returns-refunds-v1.md`

Excluded: `scripts/catalog-seed-data.ts` (untouched; SHA-256 `3e21a652…a8cfa`, same as before).

### DoorKart-Frontend (`Admin/Frontend`), base f047e61

New: `src/features/returns/return-labels.test.js`.

Modified: `src/components/layout/app-shell.jsx`, `src/hooks/use-sidebar-stats.js`,
`src/features/returns/return-labels.js`, `returns-page.jsx`, `order-returns.jsx`,
`src/features/settings/app-settings.jsx`, `settings-page.jsx`, `src/features/products/product-form-model.js`,
`product-form-model.test.js`, `product-form-steps.jsx`, `src/features/orders/orders-page.jsx`,
`src/features/notifications/template-suggestions.js`.

Excluded: `src/components/products/media-manager.jsx` (untouched; SHA-256 `24cc39b8…fcf07f5`, same as before),
`src/.next/`, `src/node_modules/`. `AGENTS.md` is unchanged.

### BuyNest root, base bf87b6c

New: `App/BuyNest/src/app/return-request/[id].tsx`, `App/BuyNest/src/features/returns/order-returns-section.tsx`,
`return-request-model.ts`, `return-request-screen.tsx`, `App/BuyNest/src/services/api/returns-api.ts`,
`App/BuyNest/src/types/returns.ts`.

Modified: `App/BuyNest/src/app/_layout.tsx`, `src/features/orders/order-detail-screen.tsx`,
`src/features/help/help-screen.tsx`, `src/services/api/api-error.ts`.

The root also tracks the backend and admin files above as ordinary files; its commit would sync exactly those
(the same list, same exclusions), as with earlier features.

---

## 3. Database

**Backup** (before the migration, database stopped): `C:\Ashu\projects\BuyNest-backups\before-customer-return-requests-2026-12-18`,
1545 files, 71,274,856 bytes, every file's SHA-256 identical to the source, with `RESTORE.txt`.

**Migration** `20261218150000_customer_return_requests`, additive:
- `Product.isReturnable`, `OrderItem.isReturnable` BOOLEAN NOT NULL DEFAULT true.
- `ReturnCaseStatus` + WITHDRAWN; enums `ReturnRequester`, `ReturnCustomerReason`, `ReturnEventActor`.
- `ReturnCase`: `requestedBy` (default SHOP), `requestedByAccountId` (FK Account, ON DELETE SET NULL),
  `customerReason`, `customerDetails`, `customerRejectionReason`, `withdrawnAt`, `deliveryRefundPaise` (default 0),
  indexes `(requestedBy, status)` and `(requestedByAccountId)`, CHECK `ReturnCase_customer_check`.
- `ReturnCaseEvent`: `actor` (default STAFF), `adminId` nullable, CHECK `ReturnCaseEvent_actor_check`, action
  check + WITHDRAW. The new checks compare the status as text (a new enum value cannot be used in the same
  transaction).

**Applied** to the development database (localhost:5433/buynest) with `prisma migrate deploy`. Afterwards:
`migrate status` up to date; `migrate diff` database vs schema: no difference; data intact: 26 orders (2 PLACED,
still due for automatic cancellation from about 20 Dec 14:22 IST), 3 return cases (all SHOP, statuses unchanged),
10 history entries (all STAFF), 317 products and 34 order lines returnable, the Test Rider account kept. The dev
database was stopped cleanly again afterwards (start it with `npm run db:dev`).

---

## 4. Tests and checks

| Check | Result |
|---|---|
| Backend: `tsc --noEmit`, production config `tsc -p tsconfig.build.json --noEmit`, `eslint .` | clean |
| Backend: full `vitest run` (real PostgreSQL, real migrations) | **773 / 773** in 55 files (721 before; 52 new: 32 API, 8 amount, 12 app logic). The first full run, before the last small changes, was 761 / 761 in 54 files. Both runs end with a vitest note "Timeout terminating forks worker" for the old file customer-blocked-app.test.ts while shutting down; every test passed and the run exits 0 |
| Admin panel: `eslint` | 0 errors (1 old warning: unused `PageHeader` in orders-page.jsx) |
| Admin panel: `vitest run` | **96 / 96** in 16 files (91 before; 5 new) |
| Admin panel: `next build` | OK, every page still pre-built (run after the backend suite, not alongside it) |
| Customer app: `tsc --noEmit`, `expo lint` | clean, 0 errors (1 old warning: unused `MinTouchTarget`) |
| Dev database: backup verified, migration applied, no drift, data intact | yes |
| Protected files (`catalog-seed-data.ts`, `media-manager.jsx`) | untouched, hashes unchanged |

New backend tests cover, among others: eligibility and the window boundary (last day open, day after closed,
setting changed); someone else's order and guest orders (404), unauthenticated (401); unpaid and undelivered;
requests switched off (staff still can); returnable at purchase vs now, both directions, and staff exceptions;
purchase prices after a price change; forged amounts/kind/status refused; the discount shared exactly; delivery
charge with the last units only and never twice (also when kept units come back later); the cap after a goodwill
refund; nothing left to refund; quantities after earlier cases; validation of reason and details; one open case
across customer and staff; idempotent retries, same key on another order; 4 identical requests at once → one
case; customer request vs staff case at once → one; withdraw vs approve at once → exactly one wins, consistent
row; withdraw rules and replays; rejected and withdrawn requests free their units; rejection reason validation
(links, markup, template braces, length) and it reaching the app and the notification, the staff note never; no
staff data in customer views; one notification per step; daily limit counting only opened cases (per account);
admin filters, summary and dashboard counts; account deletion keeps the case. The app logic tests cover choice
limits, draft checks, retry keys accepted as UUIDs, wording of every status and the new error codes. The
documented rollback SQL was also run once against the test database (throwaway test, not kept).

**Browser check** (admin dev server on port 3000, the user's; every API answer stubbed with made-up values, no
real sign-in): sidebar pill "2 return requests from customers to review"; Returns banner and **Show them** →
`status=REQUESTED&requestedBy=CUSTOMER`, two rows; Withdrawn filter; customer badges and reasons in the list;
order page shows the customer's reason and words; Reject sent `customerReason` and the staff `note` as separate
fields, after which the card shows "The customer was told: …" and the history keeps the private note; Settings →
Returns with its status line; product form Returns switch. No console errors other than the backend being off
before the stub was installed.

**App web build** (port 8081, the user's): `/return-request/<order>` renders the new screen's signed-out state
("Sign in to return items") and `/orders/<order>` still renders, both with no console errors. The web build
cannot sign in (no secure store), so the signed-in screens could not be shown there.

**Not run:** the customer app on a device; see the pending checks below.

---

## 5. Remaining risks

- **Device testing pending**: the app screens are checked by typecheck, lint and logic tests only.
- Staff-entered amounts: a staff case's `deliveryRefundPaise` stays 0, so a later customer request cannot tell
  whether staff already refunded the delivery charge inside a manual amount. The paid-minus-refunded cap and the
  shop's approval still bound it.
- A goodwill (refund-only) case lowers the ceiling for later requests but is not attributed to particular items.
- The daily limit is a rolling 24 hours from the first counted request.
- Older app versions do not show returns; they keep working (the order shape is unchanged).
- Saved notification templates are unchanged: the shop may want to add `{return_rejection_reason}` to an
  existing "Return rejected" template and reword "Return opened" now that customers start most returns.
- Not deployed: production needs the migration, then the backend, then the admin panel, then a new app build,
  each on separate approval.

## 6. Rollback

- Code: revert to the previous `main` in the three repositories; first close withdrawn requests as rejected
  (SQL in `docs/customer-return-requests.md`, verified), because older code cannot read the WITHDRAWN status. The
  new columns can stay.
- Development data: restore the verified backup (`RESTORE.txt`); anything after 16:58 on 18 Dec is lost.
- Reverse migration: possible but awkward (an enum value cannot be dropped); steps in the feature document.

## 7. Pending Android checks

Ten steps in `docs/customer-return-requests.md`, section "Still to check": the Returns section and button,
choosing items and reasons, the refund estimate, sending and the confirmation, a retry after flight mode
opening one case, withdrawing, a rejection reason shown without the staff note, pickup and refund wording,
returns switched off, sign-out leaving nothing behind, and TalkBack labels.

---

## 8. Proposed commits (after your approval), then fast-forward `main` and push `main` in each repository

1. **DoorKart-Backend** on `feature/customer-return-requests`: the backend files in section 2 (not
   `scripts/catalog-seed-data.ts`). Message: `feat(returns): customer return requests from the app, with
   withdrawal, a customer-facing rejection reason and returnable products`.
2. **DoorKart-Frontend** on `feature/customer-return-requests`: the admin files in section 2 (not
   `media-manager.jsx`, `.next`, `node_modules`). Message: `feat(returns): customer return requests in the
   panel: sidebar count, filter, labels and reasons; returns settings and returnable products`.
3. **BuyNest root** on `feature/customer-return-requests`: the app files plus the same backend and admin files
   (sync), with the same exclusions (also `Backend/scripts/catalog-seed-data.ts` and
   `Admin/Frontend/src/components/products/media-manager.jsx`). Message: `feat(app): customer return requests in
   the app; sync the backend and admin changes into the root repo`.

Each staged by name, the staged diff checked before committing; then `main` fast-forwarded locally to each branch
and `main` pushed to GitHub (no pull requests, no deployment, no production migration, no Expo/EAS build).
