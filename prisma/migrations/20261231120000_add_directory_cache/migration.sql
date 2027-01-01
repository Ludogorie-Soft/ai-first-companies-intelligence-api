-- CreateTable
CREATE TABLE "DirectoryCache" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DirectoryCache_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DirectoryCache_key_key" ON "DirectoryCache"("key");

-- CreateIndex
CREATE INDEX "DirectoryCache_expiresAt_idx" ON "DirectoryCache"("expiresAt");
