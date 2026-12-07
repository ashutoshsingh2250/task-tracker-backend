-- Deliverable 9c: RRULE series metadata, idempotent occurrences, and reminder dedupe.
-- All changes are backward-compatible: new task and notification columns are nullable.

ALTER TABLE "tasks"
  ADD COLUMN "recurrenceTimeZone" TEXT,
  ADD COLUMN "recurrenceSourceId" UUID,
  ADD COLUMN "recurrenceDate" DATE,
  ADD COLUMN "lastReminderLocalDate" DATE;

ALTER TABLE "tasks"
  ADD CONSTRAINT "tasks_recurrence_source_not_self_check" CHECK ("recurrenceSourceId" IS DISTINCT FROM "id"),
  ADD CONSTRAINT "tasks_recurrence_master_fields_check" CHECK (("recurrenceSourceId" IS NULL AND "recurrenceDate" IS NULL) OR ("recurrenceSourceId" IS NOT NULL AND "recurrenceDate" IS NOT NULL));

CREATE UNIQUE INDEX "tasks_id_tenantId_key" ON "tasks"("id", "tenantId");
ALTER TABLE "tasks"
  ADD CONSTRAINT "tasks_recurrenceSourceId_tenantId_fkey" FOREIGN KEY ("recurrenceSourceId", "tenantId") REFERENCES "tasks"("id", "tenantId") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "tasks_unique_recurrence_occurrence" ON "tasks"("recurrenceSourceId", "recurrenceDate");
CREATE INDEX "tasks_recurrence_series_due_idx" ON "tasks"("tenantId", "recurrenceRule") WHERE "recurrenceRule" IS NOT NULL AND "deletedAt" IS NULL;
CREATE INDEX "tasks_overdue_reminder_idx" ON "tasks"("tenantId", "dueAt", "lastReminderLocalDate") WHERE "dueAt" IS NOT NULL AND "deletedAt" IS NULL;

ALTER TABLE "notifications" ADD COLUMN "dedupeKey" TEXT;
CREATE UNIQUE INDEX "notifications_unique_dedupe_key" ON "notifications"("tenantId", "dedupeKey");
CREATE INDEX "notifications_pending_email_idx" ON "notifications"("tenantId", "createdAt") WHERE "channel" = 'EMAIL' AND "status" = 'PENDING';
