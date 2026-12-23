-- What the shop chose for the website's home page (admin: Website home page).
-- A new table only: nothing that exists today changes. No row, or no content, means the website's own standard page.
CREATE TABLE "HomePage" (
    "id" TEXT NOT NULL,
    "content" JSONB,
    "version" INTEGER NOT NULL DEFAULT 1,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedByAdminId" TEXT,

    CONSTRAINT "HomePage_pkey" PRIMARY KEY ("id")
);
