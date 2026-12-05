-- Deliverable 8c: day finalization, absence detection, and holiday, week-off, and leave handling.
-- See docs/DECISIONS.md, "Attendance day precedence" and "Day close, finalization, and absence detection".

-- CreateEnum
CREATE TYPE "AttendanceReviewFlag" AS ENUM ('WORKED_ON_LEAVE', 'WORKED_ON_HOLIDAY', 'WORKED_ON_WEEKOFF');

-- AlterTable
ALTER TABLE "attendance_days" ADD COLUMN     "finalizedAt" TIMESTAMPTZ,
ADD COLUMN     "reviewFlags" "AttendanceReviewFlag"[] DEFAULT ARRAY[]::"AttendanceReviewFlag"[];

-- CreateTable
CREATE TABLE "user_active_periods" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "startedAt" TIMESTAMPTZ NOT NULL,
    "endedAt" TIMESTAMPTZ,

    CONSTRAINT "user_active_periods_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "user_active_periods_dates_check" CHECK ("endedAt" IS NULL OR "endedAt" > "startedAt")
);

-- CreateIndex
CREATE INDEX "user_active_periods_tenantId_userId_startedAt_idx" ON "user_active_periods"("tenantId", "userId", "startedAt");

-- At most one open period per user.
CREATE UNIQUE INDEX "user_active_periods_one_open_key" ON "user_active_periods"("userId") WHERE "endedAt" IS NULL;

-- AddForeignKey
ALTER TABLE "user_active_periods" ADD CONSTRAINT "user_active_periods_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "user_active_periods" ADD CONSTRAINT "user_active_periods_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "user_active_periods" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_active_periods" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "user_active_periods"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Periods are opened and closed, never deleted.
GRANT SELECT, INSERT, UPDATE ON "user_active_periods" TO app_user;

-- BEGIN user_active_periods backfill
-- Periods for existing users, best effort and narrower when unsure (a missed absence does less harm than a
-- false one). The owner is subject to FORCE ROW LEVEL SECURITY and runs without a tenant, so it would see
-- no rows: FORCE is lifted for the three tables, as their owner, and restored straight after, inside this
-- migration's transaction. No BYPASSRLS, no superuser. Each statement skips users who already have
-- periods, so running the backfill again changes nothing.
ALTER TABLE "users" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_active_periods" NO FORCE ROW LEVEL SECURITY;

-- 1. From the audit trail. An activation (accepted invitation) or a reactivation to ACTIVE starts a period;
--    of several starts in a row, the last one counts. The next deactivation ends it. A period still open for
--    a user who is not ACTIVE now ends at the user's last change, and is dropped if that is not after it.
INSERT INTO "user_active_periods" ("id", "tenantId", "userId", "startedAt", "endedAt")
WITH events AS (
  SELECT u."id" AS "userId", u."tenantId", a."createdAt" AS "at",
         CASE WHEN a."action" = 'user.deactivated' THEN 'end' ELSE 'start' END AS "kind"
  FROM "audit_logs" a
  JOIN "users" u ON u."id"::text = a."entityId" AND u."tenantId" = a."tenantId"
  WHERE a."entityType" = 'User'
    AND (a."action" = 'user.deactivated'
         OR (a."action" IN ('auth.password_reset', 'user.reactivated') AND a."after"->>'status' = 'ACTIVE'))
    AND NOT EXISTS (SELECT 1 FROM "user_active_periods" p WHERE p."userId" = u."id")
),
ordered AS (
  SELECT e.*, lead(e."kind") OVER w AS "nextKind", lead(e."at") OVER w AS "nextAt"
  FROM events e
  WINDOW w AS (PARTITION BY e."userId" ORDER BY e."at", e."kind")
),
periods AS (
  SELECT o."tenantId", o."userId", o."at" AS "startedAt", CASE WHEN o."nextKind" = 'end' THEN o."nextAt" END AS "endedAt"
  FROM ordered o
  WHERE o."kind" = 'start' AND (o."nextKind" IS NULL OR o."nextKind" = 'end')
)
SELECT gen_random_uuid(), p."tenantId", p."userId", p."startedAt",
       CASE WHEN p."endedAt" IS NULL AND u."status" <> 'ACTIVE' THEN u."updatedAt" ELSE p."endedAt" END
FROM periods p
JOIN "users" u ON u."id" = p."userId"
WHERE p."endedAt" IS NOT NULL OR u."status" = 'ACTIVE' OR u."updatedAt" > p."startedAt";

-- 2. An ACTIVE user without an open period: from createdAt when the user has no period at all, otherwise
--    from the user's last change (after the last period ended).
INSERT INTO "user_active_periods" ("id", "tenantId", "userId", "startedAt", "endedAt")
SELECT gen_random_uuid(), u."tenantId", u."id",
       CASE WHEN last."endedAt" IS NULL THEN u."createdAt"
            ELSE GREATEST(u."updatedAt", last."endedAt" + interval '1 millisecond') END,
       NULL
FROM "users" u
CROSS JOIN LATERAL (SELECT max(p."endedAt") AS "endedAt" FROM "user_active_periods" p WHERE p."userId" = u."id") last
WHERE u."status" = 'ACTIVE'
  AND NOT EXISTS (SELECT 1 FROM "user_active_periods" p WHERE p."userId" = u."id" AND p."endedAt" IS NULL);

-- 3. A DEACTIVATED user with no period who once set a password (so was once active): from createdAt to the
--    user's last change. Users who never set a password were never active and get none.
INSERT INTO "user_active_periods" ("id", "tenantId", "userId", "startedAt", "endedAt")
SELECT gen_random_uuid(), u."tenantId", u."id", u."createdAt", u."updatedAt"
FROM "users" u
WHERE u."status" = 'DEACTIVATED' AND u."passwordHash" IS NOT NULL AND u."updatedAt" > u."createdAt"
  AND NOT EXISTS (SELECT 1 FROM "user_active_periods" p WHERE p."userId" = u."id");

ALTER TABLE "users" FORCE ROW LEVEL SECURITY;
ALTER TABLE "audit_logs" FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_active_periods" FORCE ROW LEVEL SECURITY;
-- END user_active_periods backfill

-- BEGIN row security check
-- The migration fails, and rolls back with the backfill, unless all three tables have RLS enabled and forced.
DO $$
DECLARE
  protected integer;
BEGIN
  SELECT count(*) INTO protected FROM pg_class
  WHERE oid IN ('"users"'::regclass, '"audit_logs"'::regclass, '"user_active_periods"'::regclass)
    AND relrowsecurity AND relforcerowsecurity;
  IF protected <> 3 THEN
    RAISE EXCEPTION 'users, audit_logs, and user_active_periods must have row level security enabled and forced';
  END IF;
END
$$;
-- END row security check

-- CreateTable
CREATE TABLE "attendance_recompute_requests" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID,
    "siteId" UUID,
    "fromDate" DATE NOT NULL,
    "toDate" DATE NOT NULL,
    "reason" TEXT NOT NULL,
    "cursorUserId" UUID,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "attendance_recompute_requests_pkey" PRIMARY KEY ("id"),
    -- One user, or the users of a site, or the whole tenant; never a user and a site at once.
    CONSTRAINT "attendance_recompute_requests_scope_check" CHECK ("userId" IS NULL OR "siteId" IS NULL),
    -- At most 400 days, so one request stays a bounded amount of work.
    CONSTRAINT "attendance_recompute_requests_dates_check" CHECK ("fromDate" <= "toDate" AND "toDate" - "fromDate" <= 400),
    CONSTRAINT "attendance_recompute_requests_reason_check" CHECK (length("reason") BETWEEN 1 AND 100)
);

-- CreateIndex
CREATE INDEX "attendance_recompute_requests_tenantId_createdAt_idx" ON "attendance_recompute_requests"("tenantId", "createdAt");

-- CreateIndex
CREATE INDEX "attendance_days_tenantId_finalizedAt_workDate_idx" ON "attendance_days"("tenantId", "finalizedAt", "workDate");

-- AddForeignKey
ALTER TABLE "attendance_recompute_requests" ADD CONSTRAINT "attendance_recompute_requests_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_recompute_requests" ADD CONSTRAINT "attendance_recompute_requests_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_recompute_requests" ADD CONSTRAINT "attendance_recompute_requests_siteId_fkey" FOREIGN KEY ("siteId") REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-level security, as on every tenant-scoped table (see 20261202183617_row_level_security).
ALTER TABLE "attendance_recompute_requests" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_recompute_requests" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "attendance_recompute_requests"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- The worker advances the cursor and deletes a request once it is done.
GRANT SELECT, INSERT, UPDATE, DELETE ON "attendance_recompute_requests" TO app_user;
