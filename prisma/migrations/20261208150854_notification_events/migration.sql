-- AlterTable
ALTER TABLE "notifications" ADD COLUMN "eventKey" TEXT;

CREATE INDEX "notifications_event_key_idx" ON "notifications" ("tenantId", "eventKey") WHERE "eventKey" IS NOT NULL;
