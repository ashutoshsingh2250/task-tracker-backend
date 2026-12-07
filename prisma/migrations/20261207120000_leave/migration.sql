-- Deliverable 10: constraints on the leave request and balance tables created in the init migration.
-- All changes are backward-compatible and add no new tables.

-- A request's range is sensible: the end is not before the start, and a half-day part only on a type
-- that allows it is enforced in the service (the type may change), so the range itself is the constraint.
ALTER TABLE "leave_requests"
  ADD CONSTRAINT "leave_requests_range_check" CHECK ("endDate" >= "startDate"),
  ADD CONSTRAINT "leave_requests_days_check" CHECK ("days" > 0),
  ADD CONSTRAINT "leave_requests_reason_check" CHECK ("reason" IS NULL OR length("reason") <= 500),
  ADD CONSTRAINT "leave_requests_decision_check"
    CHECK (("status" = 'PENDING' AND "decidedById" IS NULL AND "decidedAt" IS NULL AND "decisionNote" IS NULL)
           OR ("status" IN ('APPROVED', 'REJECTED', 'CANCELLED') AND "decidedAt" IS NOT NULL));

-- Nobody approves or rejects their own leave request (docs/DECISIONS.md, "No self-approval"); a cancel is
-- the requester's own action, so it keeps their id. The PENDING stage is always MANAGER first, and HR only
-- after the manager stage when the type requires it.
ALTER TABLE "leave_requests"
  ADD CONSTRAINT "leave_requests_not_self_reviewed_check"
    CHECK ("status" = 'PENDING' OR "status" = 'CANCELLED' OR "decidedById" IS DISTINCT FROM "userId");

-- Balances are never negative. A manual reduction can leave the credit below usedDays (the day already spent),
-- so the check keeps the two parts non-negative rather than capping usedDays at the credit.
ALTER TABLE "leave_balances"
  ADD CONSTRAINT "leave_balances_non_negative_check" CHECK ("balanceDays" >= 0 AND "usedDays" >= 0);

-- Split the credit from manual adjustments so the worker's accrual sweep is idempotent and adjustments are
-- auditable: balanceDays = creditedDays + manualDays. Defaults of 0 keep existing rows consistent.
ALTER TABLE "leave_balances"
  ADD COLUMN "creditedDays" DECIMAL(6,2) NOT NULL DEFAULT 0,
  ADD COLUMN "manualDays" DECIMAL(6,2) NOT NULL DEFAULT 0,
  ADD CONSTRAINT "leave_balances_parts_sum_check" CHECK ("balanceDays" = "creditedDays" + "manualDays");

-- Leave rows are changed, never deleted: a type is deactivated, a request is cancelled, a balance row persists
-- for its year. Match the regularization and active-period grants (the migration tests check the set).
REVOKE DELETE ON "leave_types", "leave_balances", "leave_requests" FROM app_user;
