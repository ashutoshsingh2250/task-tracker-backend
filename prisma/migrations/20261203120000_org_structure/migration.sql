-- Deliverable 6: org structure. Units are deactivated with "deletedAt" instead of being deleted, departments
-- nest through "parentId", and teams get a manager. No new tables: RLS, the tenant_isolation policy, and
-- app_user's grants on these tables come from the earlier migrations.

-- AlterTable
ALTER TABLE "legal_entities" ADD COLUMN "deletedAt" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "sites" ADD COLUMN "deletedAt" TIMESTAMPTZ;

-- AlterTable
ALTER TABLE "departments" ADD COLUMN "deletedAt" TIMESTAMPTZ,
ADD COLUMN "parentId" UUID;

-- AlterTable
ALTER TABLE "teams" ADD COLUMN "deletedAt" TIMESTAMPTZ,
ADD COLUMN "managerId" UUID;

-- Names are unique among the live units with the same parent (a null parent counts as one parent).
-- Replaces the tenant-wide unique names on legal entities, departments, and teams.
DROP INDEX "legal_entities_tenantId_name_key";
DROP INDEX "departments_tenantId_name_key";
DROP INDEX "teams_tenantId_name_key";

CREATE UNIQUE INDEX "legal_entities_unique_name" ON "legal_entities"("tenantId", "name")
  WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX "sites_unique_name" ON "sites"("tenantId", "legalEntityId", "name")
  NULLS NOT DISTINCT WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX "departments_unique_name" ON "departments"("tenantId", "parentId", "name")
  NULLS NOT DISTINCT WHERE "deletedAt" IS NULL;
CREATE UNIQUE INDEX "teams_unique_name" ON "teams"("tenantId", "departmentId", "name")
  NULLS NOT DISTINCT WHERE "deletedAt" IS NULL;

-- CreateIndex
CREATE INDEX "departments_tenantId_parentId_idx" ON "departments"("tenantId", "parentId");

-- CreateIndex
CREATE INDEX "teams_tenantId_managerId_idx" ON "teams"("tenantId", "managerId");

-- A department cannot be its own parent. Longer cycles and the depth limit are checked in the service,
-- under the tenant's org-structure lock.
ALTER TABLE "departments" ADD CONSTRAINT "departments_parent_not_self_check" CHECK ("parentId" IS DISTINCT FROM "id");

-- AddForeignKey
ALTER TABLE "departments" ADD CONSTRAINT "departments_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "departments"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "teams" ADD CONSTRAINT "teams_managerId_fkey" FOREIGN KEY ("managerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
