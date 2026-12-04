-- Attendance configuration (deliverable 8a). No new tables, so the RLS, FORCE, policy, and grants of the
-- earlier migrations still apply to every table changed here.

-- Shifts are deactivated, not deleted. Names are unique among live shifts only.
ALTER TABLE "shifts" ADD COLUMN "deletedAt" TIMESTAMPTZ;
DROP INDEX "shifts_tenantId_name_key";
CREATE UNIQUE INDEX "shifts_unique_name" ON "shifts"("tenantId", "name") WHERE "deletedAt" IS NULL;

-- Times are minutes after local midnight. Equal start and end would be a 24-hour shift, which is too long.
ALTER TABLE "shifts" ADD CONSTRAINT "shifts_timing_check" CHECK (
  "startMinute" BETWEEN 0 AND 1439
  AND "endMinute" BETWEEN 0 AND 1439
  AND "startMinute" <> "endMinute"
  AND "breakMinutes" >= 0
  AND "graceMinutes" >= 0
  AND "overtimeThresholdMinutes" >= 0
);

-- Per-site attendance policy overrides other than the outside-fence policy, which keeps its own column.
ALTER TABLE "sites" ADD COLUMN "attendancePolicy" JSONB;
ALTER TABLE "sites" ADD CONSTRAINT "sites_attendance_policy_object_check"
  CHECK ("attendancePolicy" IS NULL OR jsonb_typeof("attendancePolicy") = 'object');

ALTER TABLE "geofences" ADD CONSTRAINT "geofences_center_check"
  CHECK ("centerLat" BETWEEN -90 AND 90 AND "centerLng" BETWEEN -180 AND 180);
ALTER TABLE "geofences" ADD CONSTRAINT "geofences_radius_check" CHECK ("radiusM" BETWEEN 20 AND 5000);

ALTER TABLE "shift_assignments" ADD CONSTRAINT "shift_assignments_dates_check"
  CHECK ("endDate" IS NULL OR "endDate" >= "startDate");
CREATE INDEX "shift_assignments_tenantId_shiftId_idx" ON "shift_assignments"("tenantId", "shiftId");

-- One holiday per scope and date. A tenant-wide holiday (siteId null) is unique per date too.
CREATE UNIQUE INDEX "holidays_unique_scope_date" ON "holidays"("tenantId", "siteId", "date") NULLS NOT DISTINCT;
