-- AlterTable
ALTER TABLE "attendance_days" ADD COLUMN     "shiftFlexWindowMinutes" INTEGER,
ADD COLUMN     "shiftHalfDayPercent" INTEGER;

-- AlterTable
ALTER TABLE "shifts" ADD COLUMN     "flexWindowMinutes" INTEGER,
ADD COLUMN     "halfDayPercent" INTEGER NOT NULL DEFAULT 50;

ALTER TABLE "shifts" ADD CONSTRAINT "shift_flex_limits" CHECK (
  "halfDayPercent" BETWEEN 0 AND 100 AND
  ("flexWindowMinutes" IS NULL OR ("flexWindowMinutes" >= 0 AND "startMinute" + "flexWindowMinutes" < 1440))
);
