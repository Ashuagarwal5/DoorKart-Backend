-- Customer return requests. Additive: every existing case stays a shop case, every existing product and order
-- line stays returnable, and existing history entries stay staff entries. Backup, rollback and limits:
-- docs/customer-return-requests.md.

-- 1. Return eligibility per product, and a copy on each order line taken at purchase.
ALTER TABLE "Product" ADD COLUMN "isReturnable" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "OrderItem" ADD COLUMN "isReturnable" BOOLEAN NOT NULL DEFAULT true;

-- 2. New case status and the customer's side of a case.
ALTER TYPE "ReturnCaseStatus" ADD VALUE 'WITHDRAWN';
CREATE TYPE "ReturnRequester" AS ENUM ('SHOP', 'CUSTOMER');
CREATE TYPE "ReturnCustomerReason" AS ENUM ('DAMAGED', 'WRONG_ITEM', 'NOT_AS_DESCRIBED', 'NO_LONGER_NEEDED', 'OTHER');
CREATE TYPE "ReturnEventActor" AS ENUM ('STAFF', 'CUSTOMER');

ALTER TABLE "ReturnCase" ADD COLUMN "requestedBy" "ReturnRequester" NOT NULL DEFAULT 'SHOP',
ADD COLUMN "requestedByAccountId" TEXT,
ADD COLUMN "customerReason" "ReturnCustomerReason",
ADD COLUMN "customerDetails" TEXT,
ADD COLUMN "customerRejectionReason" TEXT,
ADD COLUMN "withdrawnAt" TIMESTAMP(3),
ADD COLUMN "deliveryRefundPaise" INTEGER NOT NULL DEFAULT 0;

-- Deleting an account keeps its return cases (they are the shop's records) but forgets who asked.
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_requestedByAccountId_fkey" FOREIGN KEY ("requestedByAccountId") REFERENCES "Account"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "ReturnCase_requestedBy_status_idx" ON "ReturnCase"("requestedBy", "status");
CREATE INDEX "ReturnCase_requestedByAccountId_idx" ON "ReturnCase"("requestedByAccountId");

-- The new enum value cannot be used in this transaction, so these checks compare the status as text.
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_customer_check" CHECK (
  -- A customer request always has the customer's reason; a shop case never does.
  ("requestedBy" = 'CUSTOMER') = ("customerReason" IS NOT NULL) AND
  ("customerDetails" IS NULL OR "requestedBy" = 'CUSTOMER') AND
  -- Only a customer can withdraw, only their own request, and a withdrawn case has its time.
  ("status"::text <> 'WITHDRAWN' OR ("requestedBy" = 'CUSTOMER' AND "withdrawnAt" IS NOT NULL)) AND
  ("withdrawnAt" IS NULL OR "status"::text = 'WITHDRAWN') AND
  -- The customer-facing rejection reason belongs to a rejected case only.
  ("customerRejectionReason" IS NULL OR "status"::text = 'REJECTED') AND
  "deliveryRefundPaise" >= 0 AND "deliveryRefundPaise" <= "requestedAmountPaise"
);

-- 3. History entries made by the customer: no staff account, marked as the customer's.
ALTER TABLE "ReturnCaseEvent" ADD COLUMN "actor" "ReturnEventActor" NOT NULL DEFAULT 'STAFF';
ALTER TABLE "ReturnCaseEvent" ALTER COLUMN "adminId" DROP NOT NULL;
ALTER TABLE "ReturnCaseEvent" ADD CONSTRAINT "ReturnCaseEvent_actor_check" CHECK (("actor" = 'STAFF') = ("adminId" IS NOT NULL));
ALTER TABLE "ReturnCaseEvent" DROP CONSTRAINT "ReturnCaseEvent_action_check";
ALTER TABLE "ReturnCaseEvent" ADD CONSTRAINT "ReturnCaseEvent_action_check" CHECK ("action" IN (
  'REQUEST','APPROVE','REJECT','WITHDRAW','SCHEDULE_PICKUP','PICKUP_FAILED','PICK_UP','RECEIVE','RESTOCK','PAY_REFUND','COMPLETE'
));
