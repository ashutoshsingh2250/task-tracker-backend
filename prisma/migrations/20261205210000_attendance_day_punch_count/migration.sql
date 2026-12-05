-- How many counted (ACCEPTED or FLAGGED) punches an attendance day was computed from. The worker's
-- recompute sweep finds days whose count differs from the punches stored, so a recompute that could not be
-- queued (Redis down) still happens, whatever the order the punches committed in.
ALTER TABLE "attendance_days" ADD COLUMN "punchCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "attendance_days" ADD CONSTRAINT "attendance_days_punch_count_check" CHECK ("punchCount" >= 0);
