-- CreateEnum
CREATE TYPE "SearchQueueStatus" AS ENUM ('QUEUED', 'RUNNING', 'COMPLETED', 'FAILED');

-- CreateTable
CREATE TABLE "SearchQueueItem" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "persona" TEXT NOT NULL,
    "location" TEXT NOT NULL,
    "keywords" TEXT NOT NULL DEFAULT '',
    "maxResults" INTEGER NOT NULL,
    "templateId" TEXT,
    "emailLanguage" TEXT NOT NULL DEFAULT 'bg',
    "includeAiEmail" BOOLEAN NOT NULL DEFAULT false,
    "searchSocialNetworks" BOOLEAN NOT NULL DEFAULT false,
    "forceRecrawl" BOOLEAN NOT NULL DEFAULT false,
    "priority" INTEGER NOT NULL DEFAULT 0,
    "status" "SearchQueueStatus" NOT NULL DEFAULT 'QUEUED',
    "batchId" TEXT,
    "errorMessage" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "startedAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "SearchQueueItem_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "SearchQueueItem_status_priority_createdAt_idx" ON "SearchQueueItem"("status", "priority", "createdAt");

-- CreateIndex
CREATE INDEX "SearchQueueItem_tenantId_status_idx" ON "SearchQueueItem"("tenantId", "status");

-- AddForeignKey
ALTER TABLE "SearchQueueItem" ADD CONSTRAINT "SearchQueueItem_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
