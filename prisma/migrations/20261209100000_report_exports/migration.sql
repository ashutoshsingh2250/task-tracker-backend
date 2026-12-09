-- Deliverable 13: report exports. A requester creates a row; the worker builds the file, uploads it to
-- object storage, and moves the row to READY or FAILED. The API role only creates and reads rows: the
-- status transitions run through a SECURITY DEFINER function owned by the migration role, which keeps
-- UPDATE and DELETE out of the app_user grants (docs/DECISIONS.md, "Report exports (deliverable 13)").

-- CreateEnum
CREATE TYPE "ReportExportStatus" AS ENUM ('QUEUED', 'RUNNING', 'READY', 'FAILED');
CREATE TYPE "ReportFormat" AS ENUM ('CSV', 'XLSX', 'PDF');

-- CreateTable
CREATE TABLE "report_exports" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID,
    "reportType" TEXT NOT NULL,
    "format" "ReportFormat" NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "status" "ReportExportStatus" NOT NULL DEFAULT 'QUEUED',
    "objectKey" TEXT,
    "scopeUserIds" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "report_exports_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "report_exports_tenantId_userId_idx" ON "report_exports"("tenantId", "userId");
CREATE INDEX "report_exports_tenantId_status_idx" ON "report_exports"("tenantId", "status");

-- AddForeignKey
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "report_exports" ADD CONSTRAINT "report_exports_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-level security, as on every tenant-scoped table (see 20261202183617_row_level_security).
ALTER TABLE "report_exports" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_exports" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "report_exports"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- The API role creates export requests and reads its tenant's rows back.
GRANT SELECT, INSERT ON "report_exports" TO app_user;

-- The worker's status transitions. The function runs as the migration role, and RLS still applies to it
-- (the policy is forced), so it only touches the calling tenant transaction's rows. Only forward
-- transitions are accepted: QUEUED to RUNNING, RUNNING to READY with the object key, and a FAILED
-- landing from either. A worker that loses the race changes nothing.
CREATE FUNCTION public.report_export_transition(
  export_id UUID,
  to_status "ReportExportStatus",
  object_key TEXT DEFAULT NULL,
  error TEXT DEFAULT NULL
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $report_export_transition$
DECLARE n INT;
BEGIN
  IF NOT (
    (to_status = 'RUNNING' AND object_key IS NULL AND error IS NULL)
    OR
    (to_status = 'READY' AND object_key IS NOT NULL AND error IS NULL)
    OR
    (to_status = 'FAILED' AND error IS NOT NULL AND object_key IS NULL)
  ) THEN
    RAISE EXCEPTION 'report_export_transition: invalid argument combination';
  END IF;

  IF to_status = 'RUNNING' THEN
    UPDATE "report_exports"
    SET "status" = 'RUNNING', "updatedAt" = now()
    WHERE "id" = export_id AND "status" = 'QUEUED';
  ELSIF to_status = 'READY' THEN
    UPDATE "report_exports"
    SET "status" = 'READY', "objectKey" = object_key, "updatedAt" = now()
    WHERE "id" = export_id AND "status" = 'RUNNING';
  ELSE
    UPDATE "report_exports"
    SET "status" = 'FAILED', "error" = error, "updatedAt" = now()
    WHERE "id" = export_id AND "status" IN ('QUEUED', 'RUNNING');
  END IF;

  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$report_export_transition$;

GRANT EXECUTE ON FUNCTION public.report_export_transition(UUID, "ReportExportStatus", TEXT, TEXT) TO app_user;

-- A scheduled report (deliverable 13, Section 8.8: scheduled report email, basic). The worker''s sweep claims
-- a schedule when nextRunAt is due, emails the owner, and advances nextRunAt in one conditional update so a
-- missed interval is not re-sent twice in one local day. The app role creates and reads schedules; the
-- claim runs through the SECURITY DEFINER function, as the export transitions do.
CREATE TABLE "report_schedules" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reportType" TEXT NOT NULL,
    "format" "ReportFormat" NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "intervalDays" INTEGER NOT NULL DEFAULT 7,
    "nextRunAt" TIMESTAMPTZ NOT NULL,
    "lastRunLocalDate" DATE,
    "scopeUserIds" JSONB,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "report_schedules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "report_schedules_interval_days_check" CHECK ("intervalDays" >= 1 AND "intervalDays" <= 366)
);

CREATE INDEX "report_schedules_tenantId_nextRunAt_idx" ON "report_schedules"("tenantId", "nextRunAt");

ALTER TABLE "report_schedules" ADD CONSTRAINT "report_schedules_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "report_schedules" ADD CONSTRAINT "report_schedules_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "report_schedules" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "report_schedules" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "report_schedules"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON "report_schedules" TO app_user;

CREATE FUNCTION public.report_schedule_claim(
  schedule_id UUID,
  claimed_run_date DATE,
  next_run_at TIMESTAMPTZ
) RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $report_schedule_claim$
DECLARE n INT;
BEGIN
  UPDATE "report_schedules"
  SET "nextRunAt" = next_run_at, "lastRunLocalDate" = claimed_run_date, "updatedAt" = now()
  WHERE "id" = schedule_id AND "nextRunAt" <= now() AND ("lastRunLocalDate" IS NULL OR "lastRunLocalDate" < claimed_run_date);
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END;
$report_schedule_claim$;

GRANT EXECUTE ON FUNCTION public.report_schedule_claim(UUID, DATE, TIMESTAMPTZ) TO app_user;
