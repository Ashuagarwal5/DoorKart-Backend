-- Lets the shop mark a customer as risky for cash on delivery or block them from ordering.
-- Additive: every existing customer simply has no flag.
CREATE TYPE "CustomerFlag" AS ENUM ('NONE', 'RISKY_COD', 'BLOCKED');

ALTER TABLE "Customer" ADD COLUMN "flag" "CustomerFlag" NOT NULL DEFAULT 'NONE',
ADD COLUMN "flagNote" TEXT,
ADD COLUMN "flaggedAt" TIMESTAMP(3);
