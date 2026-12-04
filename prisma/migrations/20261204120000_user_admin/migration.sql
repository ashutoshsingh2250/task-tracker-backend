-- Deliverable 7: user administration. Invitations expire, and validated CSV import plans are stored so an
-- apply can prove it is the file that was validated. A plan holds the file's hash and counts, never rows.

-- CreateEnum
CREATE TYPE "UserImportStatus" AS ENUM ('VALIDATED', 'APPLIED');

-- AlterTable
ALTER TABLE "users" ADD COLUMN "invitationExpiresAt" TIMESTAMPTZ;

-- CreateTable
CREATE TABLE "user_imports" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "createdById" UUID NOT NULL,
    "fileSha256" TEXT NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "errorCount" INTEGER NOT NULL,
    "status" "UserImportStatus" NOT NULL DEFAULT 'VALIDATED',
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "appliedAt" TIMESTAMPTZ,
    "createdCount" INTEGER,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "user_imports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "user_imports_tenantId_createdById_idx" ON "user_imports"("tenantId", "createdById");

-- AddForeignKey
ALTER TABLE "user_imports" ADD CONSTRAINT "user_imports_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_imports" ADD CONSTRAINT "user_imports_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-level security, as on every tenant-scoped table (see 20261202183617_row_level_security).
ALTER TABLE "user_imports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_imports" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "user_imports"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Plans are marked applied, never deleted by the app.
GRANT SELECT, INSERT, UPDATE ON "user_imports" TO app_user;
