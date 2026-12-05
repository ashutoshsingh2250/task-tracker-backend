-- Regularization requests and the punches their approval creates (deliverable 8d, docs/DECISIONS.md,
-- "Regularization requests and approval"). Backward compatible with the previous backend version: it never
-- writes regularization_requests, and its punch inserts get occurredAt from the trigger below.

-- CreateEnum
CREATE TYPE "RegularizationCorrectionType" AS ENUM ('MISSED_IN', 'MISSED_OUT', 'WRONG_TIMES', 'MISSED_BOTH');

-- Requests. The table has never been written, so the new columns can be NOT NULL. The single-punch columns
-- from deliverable 2 stay, nullable and unused, until a later release drops them (Section 6.4).
ALTER TABLE "regularization_requests"
  ADD COLUMN "correctionType" "RegularizationCorrectionType" NOT NULL,
  ADD COLUMN "proposedIn" TIMESTAMPTZ NOT NULL,
  ADD COLUMN "proposedOut" TIMESTAMPTZ NOT NULL,
  ALTER COLUMN "punchType" DROP NOT NULL,
  ALTER COLUMN "requestedTime" DROP NOT NULL;

ALTER TABLE "regularization_requests"
  ADD CONSTRAINT "regularization_requests_reason_check"
    CHECK (char_length(btrim("reason")) >= 10 AND char_length("reason") <= 500),
  ADD CONSTRAINT "regularization_requests_times_check"
    CHECK ("proposedOut" > "proposedIn" AND "proposedOut" - "proposedIn" < interval '24 hours'),
  ADD CONSTRAINT "regularization_requests_decision_check"
    CHECK ((("status" IN ('APPROVED', 'REJECTED')) = ("reviewedAt" IS NOT NULL))
           AND ("status" <> 'REJECTED' OR char_length(btrim("reviewNote")) >= 3)
           AND ("reviewNote" IS NULL OR char_length("reviewNote") <= 500)),
  ADD CONSTRAINT "regularization_requests_not_self_reviewed_check"
    CHECK ("reviewerId" IS NULL OR "reviewerId" <> "userId");

-- One open request per user and date.
CREATE UNIQUE INDEX "regularization_requests_one_open_key" ON "regularization_requests" ("userId", "workDate") WHERE "status" = 'PENDING';

-- Requests are cancelled, never deleted.
REVOKE DELETE ON "regularization_requests" FROM app_user;

-- Punches. A regularization punch has no position: it records what an approver accepted, not a device fix.
ALTER TABLE "punches"
  ADD COLUMN "occurredAt" TIMESTAMPTZ,
  ADD COLUMN "regularizationRequestId" UUID,
  ALTER COLUMN "lat" DROP NOT NULL,
  ALTER COLUMN "lng" DROP NOT NULL,
  ALTER COLUMN "withinGeofence" DROP NOT NULL;

-- BEGIN punches occurredAt backfill
-- The owner is subject to FORCE ROW LEVEL SECURITY and runs without a tenant, so it would see no punches:
-- FORCE is lifted as the table's owner and restored straight after, inside this migration's transaction.
-- No BYPASSRLS, no superuser.
ALTER TABLE "punches" NO FORCE ROW LEVEL SECURITY;
UPDATE "punches" SET "occurredAt" = "serverTime" WHERE "occurredAt" IS NULL;
ALTER TABLE "punches" FORCE ROW LEVEL SECURITY;
-- END punches occurredAt backfill

-- BEGIN row security check
-- The migration fails, and rolls back with the backfill, unless punches has RLS enabled and forced.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = '"punches"'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'punches must have row level security enabled and forced';
  END IF;
END
$$;
-- END row security check

ALTER TABLE "punches"
  ALTER COLUMN "occurredAt" SET NOT NULL,
  ALTER COLUMN "occurredAt" SET DEFAULT CURRENT_TIMESTAMP;

-- A device punch happened when the server received it. The trigger keeps that true for inserts that do not
-- know the column (the previous backend version) or leave it at its default.
CREATE FUNCTION "punches_set_occurred_at"() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW."source" <> 'REGULARIZATION' THEN
    NEW."occurredAt" := NEW."serverTime";
  END IF;
  RETURN NEW;
END
$$;
REVOKE EXECUTE ON FUNCTION "punches_set_occurred_at"() FROM PUBLIC;

CREATE TRIGGER "punches_set_occurred_at" BEFORE INSERT ON "punches"
  FOR EACH ROW EXECUTE FUNCTION "punches_set_occurred_at"();

ALTER TABLE "punches"
  ADD CONSTRAINT "punches_occurred_at_check"
    CHECK ("source" = 'REGULARIZATION' OR "occurredAt" = "serverTime"),
  ADD CONSTRAINT "punches_source_check"
    CHECK (
      ("source" = 'REGULARIZATION'
        AND "regularizationRequestId" IS NOT NULL AND "workDate" IS NOT NULL
        AND "lat" IS NULL AND "lng" IS NULL AND "withinGeofence" IS NULL AND "accuracyM" IS NULL
        AND "geofenceId" IS NULL AND "distanceM" IS NULL AND "selfieKey" IS NULL AND "deviceId" IS NULL
        AND "status" = 'ACCEPTED' AND cardinality("flags") = 0)
      OR
      ("source" <> 'REGULARIZATION'
        AND "regularizationRequestId" IS NULL
        AND "lat" IS NOT NULL AND "lng" IS NOT NULL AND "withinGeofence" IS NOT NULL)
    );

-- CreateIndex
CREATE INDEX "punches_regularizationRequestId_idx" ON "punches"("regularizationRequestId");

-- AddForeignKey
ALTER TABLE "punches" ADD CONSTRAINT "punches_regularizationRequestId_fkey" FOREIGN KEY ("regularizationRequestId") REFERENCES "regularization_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
