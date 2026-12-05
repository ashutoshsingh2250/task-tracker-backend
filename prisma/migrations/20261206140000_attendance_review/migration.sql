-- Deliverable 8e: flagged-punch reviews and the per-viewer limits on selfie and map views. See
-- docs/DECISIONS.md, "Attendance views and flagged-punch review". Backward compatible: the previous backend
-- version never reads or writes the new tables, and the new unique index on punches only restates the
-- primary key's uniqueness. The new review flag is only written by this version, which runs after the
-- migration; an older instance still serving during the rollout fails on a day that carries it, so roll out
-- before any reviews are made.

-- AlterEnum
ALTER TYPE "AttendanceReviewFlag" ADD VALUE 'PUNCH_REJECTED_ON_REVIEW';

-- CreateEnum
CREATE TYPE "PunchReviewDecision" AS ENUM ('ACKNOWLEDGED', 'REJECTED');

-- CreateEnum
CREATE TYPE "AttendanceViewKind" AS ENUM ('SELFIE', 'MAP');

-- CreateTable
CREATE TABLE "punch_reviews" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "punchId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "reviewerId" UUID NOT NULL,
    "decision" "PunchReviewDecision" NOT NULL,
    "comment" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "punch_reviews_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "punch_reviews_comment_check" CHECK (char_length(btrim("comment")) >= 3 AND char_length("comment") <= 500),
    CONSTRAINT "punch_reviews_not_self_reviewed_check" CHECK ("reviewerId" <> "userId")
);

-- CreateTable
CREATE TABLE "attendance_view_events" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "viewerId" UUID NOT NULL,
    "kind" "AttendanceViewKind" NOT NULL,
    "createdAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "attendance_view_events_pkey" PRIMARY KEY ("id")
);

-- One review per punch: the conflict target of the review insert.
CREATE UNIQUE INDEX "punch_reviews_punchId_key" ON "punch_reviews"("punchId");

-- CreateIndex
CREATE INDEX "punch_reviews_tenantId_userId_idx" ON "punch_reviews"("tenantId", "userId");

-- CreateIndex
CREATE INDEX "attendance_view_events_tenantId_viewerId_kind_createdAt_idx" ON "attendance_view_events"("tenantId", "viewerId", "kind", "createdAt");

-- The target of the (punchId, userId) foreign key, so a review's userId is always the punch's owner.
CREATE UNIQUE INDEX "punches_id_userId_key" ON "punches"("id", "userId");

-- The flagged-punch queue, oldest first. Flagged punches are a small share of all punches.
CREATE INDEX "punches_flagged_serverTime_idx" ON "punches"("tenantId", "serverTime") WHERE "status" = 'FLAGGED';

-- AddForeignKey
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_punchId_userId_fkey" FOREIGN KEY ("punchId", "userId") REFERENCES "punches"("id", "userId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "punch_reviews" ADD CONSTRAINT "punch_reviews_reviewerId_fkey" FOREIGN KEY ("reviewerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_view_events" ADD CONSTRAINT "attendance_view_events_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "attendance_view_events" ADD CONSTRAINT "attendance_view_events_viewerId_fkey" FOREIGN KEY ("viewerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "punch_reviews" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "punch_reviews" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "punch_reviews"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "attendance_view_events" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "attendance_view_events" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "attendance_view_events"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- Reviews and view events are append-only.
GRANT SELECT, INSERT ON "punch_reviews", "attendance_view_events" TO app_user;
