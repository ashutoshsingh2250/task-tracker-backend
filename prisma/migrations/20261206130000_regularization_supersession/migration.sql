-- A later approved regularization for a date replaces the earlier one (docs/DECISIONS.md, "Regularization
-- follow-ups: corrections of a corrected date"). The earlier request keeps its punches and points at the
-- request that replaced it. Backward compatible: the column is nullable and the previous backend version
-- never reads it.

ALTER TABLE "regularization_requests" ADD COLUMN "supersededByRequestId" UUID;

-- BEGIN supersession backfill
-- The previous version allowed more than one approved request for a date and counted the latest (by approval
-- time, then id). Each earlier one now points at the next, so at most one per date is in force. The owner is
-- subject to FORCE ROW LEVEL SECURITY and runs without a tenant, so it would see no requests: FORCE is lifted
-- as the table's owner and restored straight after, inside this migration's transaction. No BYPASSRLS, no superuser.
ALTER TABLE "regularization_requests" NO FORCE ROW LEVEL SECURITY;
WITH ordered AS (
  SELECT id, lead(id) OVER (PARTITION BY "userId", "workDate" ORDER BY "reviewedAt", id) AS next
  FROM "regularization_requests"
  WHERE "status" = 'APPROVED'
)
UPDATE "regularization_requests" r SET "supersededByRequestId" = o.next
FROM ordered o
WHERE r.id = o.id AND o.next IS NOT NULL AND r."supersededByRequestId" IS NULL;
ALTER TABLE "regularization_requests" FORCE ROW LEVEL SECURITY;
-- END supersession backfill

-- BEGIN row security check
-- The migration fails, and rolls back with the backfill, unless regularization_requests has RLS enabled and forced.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid = '"regularization_requests"'::regclass AND relrowsecurity AND relforcerowsecurity) THEN
    RAISE EXCEPTION 'regularization_requests must have row level security enabled and forced';
  END IF;
END
$$;
-- END row security check

-- Only an approved request can be superseded, and never by itself.
ALTER TABLE "regularization_requests"
  ADD CONSTRAINT "regularization_requests_superseded_check"
    CHECK ("supersededByRequestId" IS NULL OR ("status" = 'APPROVED' AND "supersededByRequestId" <> "id"));

-- A request replaces at most one other.
CREATE UNIQUE INDEX "regularization_requests_supersededByRequestId_key" ON "regularization_requests"("supersededByRequestId");

-- At most one approved request in force per user and date.
CREATE UNIQUE INDEX "regularization_requests_one_in_force_key" ON "regularization_requests" ("userId", "workDate")
  WHERE "status" = 'APPROVED' AND "supersededByRequestId" IS NULL;

-- AddForeignKey
ALTER TABLE "regularization_requests" ADD CONSTRAINT "regularization_requests_supersededByRequestId_fkey" FOREIGN KEY ("supersededByRequestId") REFERENCES "regularization_requests"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Unchanged from regularization_requests (no DELETE); stated again for the new column.
GRANT SELECT, INSERT, UPDATE ON "regularization_requests" TO app_user;
