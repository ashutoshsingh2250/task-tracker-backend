-- Privileges of the application role (PROJECT_SPEC.md Section 6.3). This file and later migrations are
-- the only source of app_user's table privileges; every new table needs an explicit grant.
-- app_user is a cluster role with a password, so it is created when the database is provisioned
-- (scripts/provision-database.sql) and only checked here.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    RAISE EXCEPTION 'Role app_user does not exist. Run scripts/provision-database.sql first.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
    WHERE rolname = 'app_user' AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb)
  ) THEN
    RAISE EXCEPTION 'Role app_user must not have SUPERUSER, BYPASSRLS, CREATEROLE, or CREATEDB.';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO app_user;

-- Remove any default privileges the provisioning step gave app_user (the local infra/postgres/init script
-- grants full DML on new tables), and any grants already made, so only the grants below apply.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM app_user;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM app_user;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM app_user;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM app_user;

-- Tenants are created by provisioning, not by the app. Not tenant-scoped, so no RLS.
GRANT SELECT ON "tenants" TO app_user;

-- Append-only: the app can never update or delete punches or audit entries.
GRANT SELECT, INSERT ON "punches", "audit_logs" TO app_user;
GRANT USAGE ON SEQUENCE "audit_logs_id_seq" TO app_user;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  "legal_entities",
  "sites",
  "geofences",
  "departments",
  "teams",
  "users",
  "roles",
  "role_permissions",
  "role_assignments",
  "sessions",
  "shifts",
  "shift_assignments",
  "holidays",
  "attendance_days",
  "regularization_requests",
  "leave_types",
  "leave_balances",
  "leave_requests",
  "task_statuses",
  "tasks",
  "task_comments",
  "task_attachments",
  "task_watchers",
  "task_activities",
  "time_entries",
  "notifications",
  "push_subscriptions"
TO app_user;
