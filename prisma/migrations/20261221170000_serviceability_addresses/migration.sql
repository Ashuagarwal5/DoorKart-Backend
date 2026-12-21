-- Phase C1 of the platform enhancements: serviceability decided by the server from the address.
-- - Delivery areas serve a list of pincodes (DeliveryAreaPincode) and may limit delivery to a straight-line radius
--   from the shop. Each area's existing pincode is copied into its list; the old column stays for one release.
-- - Addresses and orders get a state, delivery instructions and an optional map pin (used from Phase C2).
-- - An order whose area needs a pin but got none waits for a phone check (Order.locationCheck), done by staff with
--   the new per-staff permission (AdminUser.canCheckLocations) and recorded in the audit log.
-- Every addition is nullable or has a default: existing areas, addresses, orders and staff work exactly as before.

CREATE TYPE "LocationCheck" AS ENUM ('NOT_NEEDED', 'PENDING', 'CHECKED');

ALTER TYPE "SecurityAuditAction" ADD VALUE 'STAFF_PERMISSION_CHANGED';
ALTER TYPE "SecurityAuditAction" ADD VALUE 'LOCATION_CHECKED';

CREATE TABLE "DeliveryAreaPincode" (
    "id" TEXT NOT NULL,
    "areaId" TEXT NOT NULL,
    "pincode" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "DeliveryAreaPincode_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeliveryAreaPincode_areaId_pincode_key" ON "DeliveryAreaPincode"("areaId", "pincode");
CREATE INDEX "DeliveryAreaPincode_pincode_idx" ON "DeliveryAreaPincode"("pincode");

ALTER TABLE "DeliveryAreaPincode" ADD CONSTRAINT "DeliveryAreaPincode_areaId_fkey" FOREIGN KEY ("areaId") REFERENCES "DeliveryArea"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "DeliveryArea" ADD COLUMN "maxDeliveryRadiusKm" INTEGER;

ALTER TABLE "AccountAddress" ADD COLUMN "state" TEXT,
ADD COLUMN "deliveryInstructions" TEXT,
ADD COLUMN "latitude" DECIMAL(9,6),
ADD COLUMN "longitude" DECIMAL(9,6);

ALTER TABLE "Order" ADD COLUMN "state" TEXT,
ADD COLUMN "deliveryInstructions" TEXT,
ADD COLUMN "latitude" DECIMAL(9,6),
ADD COLUMN "longitude" DECIMAL(9,6),
ADD COLUMN "locationCheck" "LocationCheck" NOT NULL DEFAULT 'NOT_NEEDED',
ADD COLUMN "locationCheckedAt" TIMESTAMP(3),
ADD COLUMN "locationCheckedById" TEXT,
ADD COLUMN "locationCheckedByName" TEXT;

ALTER TABLE "AdminUser" ADD COLUMN "canCheckLocations" BOOLEAN NOT NULL DEFAULT false;

-- Each area's current pincode becomes the first entry of its list.
INSERT INTO "DeliveryAreaPincode" ("id", "areaId", "pincode")
SELECT 'dap_' || md5("id" || "pincode"), "id", "pincode" FROM "DeliveryArea" WHERE "pincode" IS NOT NULL;

-- Hand-written, as in the earlier migrations: Prisma cannot express CHECK constraints.
ALTER TABLE "DeliveryAreaPincode" ADD CONSTRAINT "DeliveryAreaPincode_pincode_format" CHECK ("pincode" ~ '^[1-9][0-9]{5}$');
ALTER TABLE "DeliveryArea" ADD CONSTRAINT "DeliveryArea_maxDeliveryRadiusKm_range" CHECK ("maxDeliveryRadiusKm" IS NULL OR "maxDeliveryRadiusKm" BETWEEN 1 AND 100);
-- A pin is both coordinates or neither, inside the valid range.
ALTER TABLE "AccountAddress" ADD CONSTRAINT "AccountAddress_pin_valid" CHECK (
  ("latitude" IS NULL) = ("longitude" IS NULL)
  AND ("latitude" IS NULL OR ("latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180))
);
ALTER TABLE "Order" ADD CONSTRAINT "Order_pin_valid" CHECK (
  ("latitude" IS NULL) = ("longitude" IS NULL)
  AND ("latitude" IS NULL OR ("latitude" BETWEEN -90 AND 90 AND "longitude" BETWEEN -180 AND 180))
);
-- A checked location records who checked it and when.
ALTER TABLE "Order" ADD CONSTRAINT "Order_locationCheck_recorded" CHECK (
  "locationCheck" <> 'CHECKED' OR ("locationCheckedAt" IS NOT NULL AND "locationCheckedByName" IS NOT NULL)
);
