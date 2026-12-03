-- A system role always has a key, and a custom role never has one.
ALTER TABLE "roles"
  ADD CONSTRAINT "roles_system_key_check" CHECK ("isSystem" = ("systemKey" IS NOT NULL));

-- TENANT, SELF, and REPORTS need no target; every other scope names one.
ALTER TABLE "role_assignments"
  ADD CONSTRAINT "role_assignments_scope_id_check"
  CHECK (("scope" IN ('TENANT', 'SELF', 'REPORTS')) = ("scopeId" IS NULL));

-- The same role cannot be assigned twice at the same scope. NULLS NOT DISTINCT treats two
-- TENANT-scope rows (scopeId null) as duplicates.
CREATE UNIQUE INDEX "role_assignments_unique_grant"
  ON "role_assignments" ("tenantId", "userId", "roleId", "scope", "scopeId") NULLS NOT DISTINCT;
