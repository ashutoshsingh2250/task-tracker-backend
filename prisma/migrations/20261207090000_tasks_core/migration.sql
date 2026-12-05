-- Deliverable 9a: core tasks, statuses, Kanban ordering, watchers, and activity. See docs/DECISIONS.md,
-- "Tasks core (deliverable 9a)". Backward compatible: no backend version before this one reads or writes the
-- task tables, the new columns have defaults or are nullable, and the dropped unique index is replaced by a
-- narrower one. Every table touched here already has RLS enabled and forced with the tenant_isolation policy
-- (migration row_level_security), which the migration test checks.

-- AlterEnum
ALTER TYPE "TaskActivityType" ADD VALUE 'MOVED';
ALTER TYPE "TaskActivityType" ADD VALUE 'WATCHER_CHANGED';

-- Statuses are deactivated, never deleted; names are unique among live statuses only.
ALTER TABLE "task_statuses" ADD COLUMN "deletedAt" TIMESTAMPTZ;
DROP INDEX "task_statuses_tenantId_name_key";
CREATE UNIQUE INDEX "task_statuses_unique_name" ON "task_statuses"("tenantId", "name") WHERE "deletedAt" IS NULL;
ALTER TABLE "task_statuses" ADD CONSTRAINT "task_statuses_name_check" CHECK (char_length(btrim("name")) >= 1 AND char_length("name") <= 50);
ALTER TABLE "task_statuses" ADD CONSTRAINT "task_statuses_sort_order_check" CHECK ("sortOrder" >= 0);

-- AlterTable
ALTER TABLE "tasks" ADD COLUMN "startAt" TIMESTAMPTZ,
ADD COLUMN "version" INTEGER NOT NULL DEFAULT 1;

ALTER TABLE "tasks" ADD CONSTRAINT "tasks_title_check" CHECK (char_length(btrim("title")) >= 1 AND char_length("title") <= 200);
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_description_check" CHECK ("description" IS NULL OR char_length("description") <= 5000);
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_dates_check" CHECK ("startAt" IS NULL OR "dueAt" IS NULL OR "dueAt" >= "startAt");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_parent_not_self_check" CHECK ("parentId" IS DISTINCT FROM "id");
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_version_check" CHECK ("version" >= 1);

-- The daily creation limit counts a creator's tasks since local midnight.
CREATE INDEX "tasks_tenantId_creatorId_createdAt_idx" ON "tasks"("tenantId", "creatorId", "createdAt");

-- Board order: one key per position among the live tasks of a status. Archived tasks keep a stale key and get
-- a new one when restored.
CREATE UNIQUE INDEX "tasks_unique_sort_key" ON "tasks"("statusId", "sortOrder") WHERE "deletedAt" IS NULL;

-- Subtasks are one level deep in Phase 1: a subtask's parent has no parent, and a task with subtasks is not
-- a subtask. The API checks this first; the trigger is the database backstop. It runs as the caller, so RLS
-- limits it to the caller's tenant like any other query.
CREATE FUNCTION tasks_one_level_subtasks() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW."parentId" IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM tasks p WHERE p.id = NEW."parentId" AND p."parentId" IS NOT NULL) THEN
      RAISE EXCEPTION 'tasks_one_level_subtasks: a subtask cannot have subtasks' USING ERRCODE = 'check_violation';
    END IF;
    IF EXISTS (SELECT 1 FROM tasks c WHERE c."parentId" = NEW.id) THEN
      RAISE EXCEPTION 'tasks_one_level_subtasks: a task with subtasks cannot become a subtask' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION tasks_one_level_subtasks() FROM PUBLIC;

CREATE TRIGGER tasks_one_level_subtasks
BEFORE INSERT OR UPDATE OF "parentId" ON "tasks"
FOR EACH ROW EXECUTE FUNCTION tasks_one_level_subtasks();

-- Tasks are archived and statuses deactivated, never deleted. Activity is append-only. Watchers are removed
-- when someone stops watching.
REVOKE DELETE ON "tasks", "task_statuses" FROM app_user;
REVOKE UPDATE, DELETE ON "task_activities" FROM app_user;
GRANT SELECT, INSERT, UPDATE ON "tasks", "task_statuses" TO app_user;
GRANT SELECT, INSERT ON "task_activities" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "task_watchers" TO app_user;
