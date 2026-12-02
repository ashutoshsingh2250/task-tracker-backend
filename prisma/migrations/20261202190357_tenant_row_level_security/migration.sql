-- The tenants row itself is isolated by its id, so a tenant context sees and updates only its own row.
-- FORCE applies this to the owner role too: creating a tenant means setting app.tenant_id to the new id
-- first (src/tenants/create-tenant.ts). Looking up a tenant before its id is known (the slug at login,
-- the worker's tenant list) needs SECURITY DEFINER functions, added with the deliverables that use them.
ALTER TABLE "tenants" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "tenants" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "tenants"
  USING ("id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("id" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Tenant settings are edited from the admin console. Tenants are not created or deleted by the app.
GRANT UPDATE ON "tenants" TO app_user;
