-- Creates the two database roles and the database. Run once per Postgres cluster as a superuser,
-- before the first migration:
--   psql -v ON_ERROR_STOP=1 -v db=tasktracker -v owner_password=... -v app_password=... \
--     -f scripts/provision-database.sql
-- tasktracker_owner owns the database and schema and runs migrations (MIGRATION_DATABASE_URL).
-- app_user is the application role (DATABASE_URL): no ownership, no superuser, no BYPASSRLS, so RLS
-- always applies to it. Its table privileges come from the app_user_privileges migration.
-- Neither role gets CREATEDB or pg_signal_backend here: only CI and the local infra init script grant
-- them, for the integration tests' throwaway databases.
CREATE ROLE tasktracker_owner LOGIN PASSWORD :'owner_password';
CREATE ROLE app_user LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS PASSWORD :'app_password';
CREATE DATABASE :"db" OWNER tasktracker_owner;

\connect :"db"
REVOKE ALL ON DATABASE :"db" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE :"db" TO app_user;
ALTER SCHEMA public OWNER TO tasktracker_owner;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO app_user;
