-- "Tell me when it's back": one row per customer and sold-out product. Asking again after a message reuses the row.
-- A new table only: no existing table changes.
CREATE TYPE "StockAlertEmailStatus" AS ENUM ('PENDING', 'SENT', 'SKIPPED', 'FAILED');

CREATE TABLE "StockAlert" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readySince" TIMESTAMP(3),
    "notifiedAt" TIMESTAMP(3),
    "emailStatus" "StockAlertEmailStatus",
    "emailAttempts" INTEGER NOT NULL DEFAULT 0,
    "emailNextAt" TIMESTAMP(3),
    "emailTriedAt" TIMESTAMP(3),

    CONSTRAINT "StockAlert_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StockAlert_accountId_productId_key" ON "StockAlert"("accountId", "productId");
CREATE INDEX "StockAlert_productId_notifiedAt_idx" ON "StockAlert"("productId", "notifiedAt");
CREATE INDEX "StockAlert_notifiedAt_readySince_idx" ON "StockAlert"("notifiedAt", "readySince");
CREATE INDEX "StockAlert_emailStatus_emailNextAt_idx" ON "StockAlert"("emailStatus", "emailNextAt");
CREATE INDEX "StockAlert_emailTriedAt_idx" ON "StockAlert"("emailTriedAt");

ALTER TABLE "StockAlert" ADD CONSTRAINT "StockAlert_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "StockAlert" ADD CONSTRAINT "StockAlert_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The message, ready to use and editable under Notifications. Left out if the shop already has one for this event.
INSERT INTO "NotificationTemplate" ("id", "key", "name", "eventKey", "title", "body", "isEnabled", "updatedAt")
SELECT 'template-product-back-in-stock', 'product_back_in_stock', 'Back in stock', 'PRODUCT_BACK_IN_STOCK',
       '{product_name} is back in stock',
       'You asked us to tell you when {product_name} was back, and it is. We can''t reserve it for you.',
       true, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM "NotificationTemplate" WHERE "eventKey" = 'PRODUCT_BACK_IN_STOCK' OR "key" = 'product_back_in_stock');
