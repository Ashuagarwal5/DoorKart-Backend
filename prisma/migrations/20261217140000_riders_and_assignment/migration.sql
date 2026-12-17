-- Riders: a staff role, the rider on each delivery and pickup, and a permanent history of assignments.
-- Additive. The new role value is not used in this migration (PostgreSQL forbids using a new enum value in
-- the transaction that adds it); "only a rider can be assigned" is enforced by the service.
ALTER TYPE "AdminRole" ADD VALUE 'RIDER';

ALTER TABLE "Order" ADD COLUMN "riderId" TEXT, ADD COLUMN "riderAssignedAt" TIMESTAMP(3);
ALTER TABLE "ReturnCase" ADD COLUMN "pickupRiderId" TEXT;

CREATE TABLE "RiderAssignment" (
  "id" TEXT NOT NULL,
  "orderId" TEXT,
  "returnCaseId" TEXT,
  "fromRiderId" TEXT,
  "toRiderId" TEXT,
  "reason" TEXT,
  "assignedByAdminId" TEXT,
  "assignedByName" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "requestFingerprint" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RiderAssignment_pkey" PRIMARY KEY ("id"),
  -- Exactly one task, and a row only when someone actually changes.
  CONSTRAINT "RiderAssignment_task_check" CHECK (("orderId" IS NULL) <> ("returnCaseId" IS NULL)),
  CONSTRAINT "RiderAssignment_change_check" CHECK ("fromRiderId" IS DISTINCT FROM "toRiderId"),
  -- A rider never loses a task without a reason on record.
  CONSTRAINT "RiderAssignment_reason_check" CHECK ("fromRiderId" IS NULL OR length(trim(coalesce("reason", ''))) >= 5)
);
CREATE UNIQUE INDEX "RiderAssignment_requestId_key" ON "RiderAssignment"("requestId");
CREATE INDEX "RiderAssignment_orderId_createdAt_id_idx" ON "RiderAssignment"("orderId", "createdAt", "id");
CREATE INDEX "RiderAssignment_returnCaseId_createdAt_id_idx" ON "RiderAssignment"("returnCaseId", "createdAt", "id");
CREATE INDEX "RiderAssignment_toRiderId_createdAt_idx" ON "RiderAssignment"("toRiderId", "createdAt");
CREATE INDEX "RiderAssignment_fromRiderId_createdAt_idx" ON "RiderAssignment"("fromRiderId", "createdAt");
CREATE INDEX "Order_riderId_orderStatus_idx" ON "Order"("riderId", "orderStatus");
CREATE INDEX "ReturnCase_pickupRiderId_idx" ON "ReturnCase"("pickupRiderId");

ALTER TABLE "Order" ADD CONSTRAINT "Order_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ReturnCase" ADD CONSTRAINT "ReturnCase_pickupRiderId_fkey" FOREIGN KEY ("pickupRiderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderAssignment" ADD CONSTRAINT "RiderAssignment_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderAssignment" ADD CONSTRAINT "RiderAssignment_returnCaseId_fkey" FOREIGN KEY ("returnCaseId") REFERENCES "ReturnCase"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderAssignment" ADD CONSTRAINT "RiderAssignment_fromRiderId_fkey" FOREIGN KEY ("fromRiderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderAssignment" ADD CONSTRAINT "RiderAssignment_toRiderId_fkey" FOREIGN KEY ("toRiderId") REFERENCES "AdminUser"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Assignment history is permanent, like payments (the function comes from the payments migration).
CREATE TRIGGER "RiderAssignment_permanent" BEFORE UPDATE OR DELETE ON "RiderAssignment"
  FOR EACH ROW EXECUTE FUNCTION "forbid_row_change"();
