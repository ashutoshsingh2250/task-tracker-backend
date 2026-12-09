-- Deliverable 14: tenant audit export jobs. AuditLog remains append-only; these rows track the export lifecycle.
CREATE TYPE "AuditExportStatus" AS ENUM ('QUEUED', 'RUNNING', 'READY', 'FAILED');

CREATE TABLE "audit_exports" (
  "id" UUID NOT NULL,
  "tenantId" UUID NOT NULL,
  "userId" UUID NOT NULL,
  "filters" JSONB NOT NULL DEFAULT '{}',
  "status" "AuditExportStatus" NOT NULL DEFAULT 'QUEUED',
  "objectKey" TEXT,
  "error" TEXT,
  "cutoffAt" TIMESTAMPTZ NOT NULL,
  "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ NOT NULL,
  CONSTRAINT "audit_exports_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "audit_exports_tenantId_userId_createdAt_idx" ON "audit_exports"("tenantId", "userId", "createdAt");
CREATE INDEX "audit_exports_tenantId_status_idx" ON "audit_exports"("tenantId", "status");
ALTER TABLE "audit_exports" ADD CONSTRAINT "audit_exports_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "audit_exports" ADD CONSTRAINT "audit_exports_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "audit_exports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "audit_exports" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "audit_exports"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT ON "audit_exports" TO app_user;

CREATE FUNCTION public.audit_export_transition(
  export_id UUID,
  to_status "AuditExportStatus",
  object_key TEXT DEFAULT NULL,
  failure_class TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $audit_export_transition$
DECLARE n INT;
BEGIN
  IF NOT (
    (to_status = 'RUNNING' AND object_key IS NULL AND failure_class IS NULL)
    OR (to_status = 'READY' AND object_key IS NOT NULL AND failure_class IS NULL)
    OR (to_status = 'FAILED' AND failure_class IS NOT NULL AND object_key IS NULL)
  ) THEN
    RAISE EXCEPTION 'audit_export_transition: invalid argument combination';
  END IF;

  IF to_status = 'RUNNING' THEN
    UPDATE "audit_exports" SET "status" = 'RUNNING', "updatedAt" = now()
    WHERE "id" = export_id AND "status" = 'QUEUED' AND "tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid;
  ELSIF to_status = 'READY' THEN
    UPDATE "audit_exports" SET "status" = 'READY', "objectKey" = object_key, "updatedAt" = now()
    WHERE "id" = export_id AND "status" = 'RUNNING' AND "tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid;
  ELSE
    UPDATE "audit_exports" SET "status" = 'FAILED', "error" = failure_class, "updatedAt" = now()
    WHERE "id" = export_id AND "status" IN ('QUEUED', 'RUNNING') AND "tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid;
  END IF;

  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$audit_export_transition$;

GRANT EXECUTE ON FUNCTION public.audit_export_transition(UUID, "AuditExportStatus", TEXT, TEXT) TO app_user;
