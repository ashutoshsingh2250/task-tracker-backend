-- AlterEnum
-- New enum values cannot be used in the transaction that adds them, so the constraints that name them
-- are in the next migration (rbac_constraints).
ALTER TYPE "RoleScope" ADD VALUE 'DEPARTMENT';
ALTER TYPE "RoleScope" ADD VALUE 'REPORTS';

-- AlterTable
ALTER TABLE "roles" ADD COLUMN     "systemKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "roles_tenantId_systemKey_key" ON "roles"("tenantId", "systemKey");
