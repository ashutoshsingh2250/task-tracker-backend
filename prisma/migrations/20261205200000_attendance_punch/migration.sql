-- Deliverable 8b: punches and attendance days (PROJECT_SPEC.md Section 8.3). No new tables: punches and
-- attendance_days already have RLS enabled and forced, the tenant_isolation policy, and their grants
-- (punches stay SELECT and INSERT only for app_user).

-- Two more day statuses (docs/DECISIONS.md, "Attendance day statuses"). ON_LEAVE is the existing LEAVE.
ALTER TYPE "AttendanceStatus" ADD VALUE 'HALF_DAY';
ALTER TYPE "AttendanceStatus" ADD VALUE 'REGULARIZATION_PENDING';

CREATE TYPE "PunchRejectionReason" AS ENUM ('OUTSIDE_GEOFENCE', 'NO_ACTIVE_GEOFENCE');

-- Punches: where and for which day a punch counts, how far it was from the nearest fence, and why it was
-- rejected. Rows made before this migration keep nulls.
ALTER TABLE "punches"
  ADD COLUMN "siteId" UUID,
  ADD COLUMN "workDate" DATE,
  ADD COLUMN "distanceM" DOUBLE PRECISION,
  ADD COLUMN "rejectionReason" "PunchRejectionReason";

ALTER TABLE "punches" ADD CONSTRAINT "punches_siteId_fkey"
  FOREIGN KEY ("siteId") REFERENCES "sites"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "punches" ADD CONSTRAINT "punches_position_check"
  CHECK ("lat" BETWEEN -90 AND 90 AND "lng" BETWEEN -180 AND 180);
ALTER TABLE "punches" ADD CONSTRAINT "punches_measurements_check"
  CHECK (("accuracyM" IS NULL OR "accuracyM" >= 0) AND ("distanceM" IS NULL OR "distanceM" >= 0));
ALTER TABLE "punches" ADD CONSTRAINT "punches_rejection_check"
  CHECK (("status" = 'REJECTED') = ("rejectionReason" IS NOT NULL));

-- A selfie object backs exactly one punch.
CREATE UNIQUE INDEX "punches_selfieKey_key" ON "punches"("selfieKey");
CREATE INDEX "punches_tenantId_userId_workDate_idx" ON "punches"("tenantId", "userId", "workDate");

-- Attendance days: breaks taken, and the shift timing the day was first computed with.
ALTER TABLE "attendance_days"
  ADD COLUMN "breakMinutes" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "shiftId" UUID,
  ADD COLUMN "shiftStartMinute" INTEGER,
  ADD COLUMN "shiftEndMinute" INTEGER,
  ADD COLUMN "shiftBreakMinutes" INTEGER,
  ADD COLUMN "shiftGraceMinutes" INTEGER,
  ADD COLUMN "shiftOvertimeThresholdMinutes" INTEGER,
  ADD COLUMN "shiftWeeklyOff" "Weekday"[] DEFAULT ARRAY[]::"Weekday"[];

ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_shiftId_fkey"
  FOREIGN KEY ("shiftId") REFERENCES "shifts"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_minutes_check"
  CHECK ("workedMinutes" >= 0 AND "lateMinutes" >= 0 AND "earlyOutMinutes" >= 0
         AND "overtimeMinutes" >= 0 AND "breakMinutes" >= 0);

-- The snapshot is all or nothing, and uses the same timing rules as shifts_timing_check.
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_shift_snapshot_check"
  CHECK (
    ("shiftId" IS NULL AND "shiftStartMinute" IS NULL AND "shiftEndMinute" IS NULL AND "shiftBreakMinutes" IS NULL
      AND "shiftGraceMinutes" IS NULL AND "shiftOvertimeThresholdMinutes" IS NULL)
    OR
    ("shiftId" IS NOT NULL
      AND "shiftStartMinute" BETWEEN 0 AND 1439 AND "shiftEndMinute" BETWEEN 0 AND 1439
      AND "shiftStartMinute" <> "shiftEndMinute"
      AND "shiftBreakMinutes" >= 0 AND "shiftGraceMinutes" >= 0 AND "shiftOvertimeThresholdMinutes" >= 0)
  );

-- The worker's list of active tenants, for the attendance recompute sweep (Section 6.3). Returns ids only.
-- Uses the tenant_directory policy (migration auth) for the one query, as tenant_id_for_slug does.
CREATE FUNCTION public.active_tenant_ids()
  RETURNS SETOF uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
BEGIN
  PERFORM set_config('app.tenant_directory', 'on', true);
  RETURN QUERY SELECT t."id" FROM public."tenants" t WHERE t."status" = 'ACTIVE' ORDER BY t."id";
  PERFORM set_config('app.tenant_directory', '', true);
END
$$;

REVOKE ALL ON FUNCTION public.active_tenant_ids() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.active_tenant_ids() TO app_user;
