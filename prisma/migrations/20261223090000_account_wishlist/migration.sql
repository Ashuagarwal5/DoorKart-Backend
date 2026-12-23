-- Products a customer saved to their account, so the wishlist follows them between devices.
-- A new table only: nothing that exists today changes.
CREATE TABLE "WishlistItem" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "WishlistItem_pkey" PRIMARY KEY ("id")
);

-- One row per product and account, however often it is saved.
CREATE UNIQUE INDEX "WishlistItem_accountId_productId_key" ON "WishlistItem"("accountId", "productId");
CREATE INDEX "WishlistItem_accountId_createdAt_id_idx" ON "WishlistItem"("accountId", "createdAt", "id");
CREATE INDEX "WishlistItem_productId_idx" ON "WishlistItem"("productId");

ALTER TABLE "WishlistItem" ADD CONSTRAINT "WishlistItem_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "WishlistItem" ADD CONSTRAINT "WishlistItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
