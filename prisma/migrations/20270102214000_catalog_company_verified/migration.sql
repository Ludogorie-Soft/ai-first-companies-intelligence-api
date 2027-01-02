-- AlterTable
ALTER TABLE "TenantCompany" ADD COLUMN "verified" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "DiscoveryCandidate" ADD COLUMN "verified" BOOLEAN NOT NULL DEFAULT false;
