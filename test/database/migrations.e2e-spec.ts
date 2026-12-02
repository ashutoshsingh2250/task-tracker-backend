import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { ownerClient } from './helpers.js';

const TENANT_SETTING = "NULLIF(current_setting('app.tenant_id'::text, true), ''::text))::uuid";

describe('Migrations on a fresh database', () => {
  let owner: PrismaClient;

  beforeAll(() => {
    owner = ownerClient();
  });

  afterAll(async () => {
    await owner.$disconnect();
  });

  it('enables and forces RLS with a tenant_isolation policy on tenants and every table that has a tenantId column', async () => {
    const tables = await owner.$queryRaw<
      {
        table: string;
        key: string;
        enabled: boolean;
        forced: boolean;
        using: string | null;
        check: string | null;
        allRoles: boolean | null;
      }[]
    >`
      WITH scoped AS (
        SELECT c.oid, c.relname, c.relrowsecurity, c.relforcerowsecurity,
               CASE WHEN c.relname = 'tenants' THEN 'id' ELSE 'tenantId' END AS key
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
        WHERE c.relkind IN ('r', 'p')
          AND (c.relname = 'tenants' OR EXISTS (
            SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped
          ))
      )
      SELECT s.relname AS "table",
             quote_ident(s.key) AS "key",
             s.relrowsecurity AS "enabled",
             s.relforcerowsecurity AS "forced",
             pg_get_expr(p.polqual, p.polrelid) AS "using",
             pg_get_expr(p.polwithcheck, p.polrelid) AS "check",
             p.polroles = '{0}' AS "allRoles"
      FROM scoped s
      LEFT JOIN pg_policy p ON p.polrelid = s.oid AND p.polname = 'tenant_isolation' AND p.polcmd = '*'
      ORDER BY s.relname`;

    expect(tables.map((t) => t.table)).toEqual(expect.arrayContaining(['audit_logs', 'punches', 'tenants', 'users']));
    const unprotected = tables
      .filter((t) => {
        const expected = `(${t.key} = (${TENANT_SETTING})`;
        return !t.enabled || !t.forced || !t.allRoles || t.using !== expected || t.check !== expected;
      })
      .map((t) => t.table);
    expect(unprotected).toEqual([]);
  });

  it('runs migrations as a role that is not a superuser and does not have BYPASSRLS', async () => {
    const [role] = await owner.$queryRaw<{ name: string; super: boolean; bypassRls: boolean }[]>`
      SELECT rolname AS "name", rolsuper AS "super", rolbypassrls AS "bypassRls"
      FROM pg_roles WHERE rolname = current_user`;

    expect(role).toEqual({ name: 'tasktracker_owner', super: false, bypassRls: false });
  });

  it('gives app_user no superuser, BYPASSRLS, CREATEROLE, or CREATEDB, and no owned objects', async () => {
    const [role] = await owner.$queryRaw<
      { super: boolean; bypassRls: boolean; createRole: boolean; createDb: boolean; owned: number }[]
    >`
      SELECT r.rolsuper AS "super", r.rolbypassrls AS "bypassRls", r.rolcreaterole AS "createRole",
             r.rolcreatedb AS "createDb",
             (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid)
               + (SELECT count(*)::int FROM pg_namespace s WHERE s.nspowner = r.oid) AS "owned"
      FROM pg_roles r WHERE r.rolname = 'app_user'`;

    expect(role).toEqual({ super: false, bypassRls: false, createRole: false, createDb: false, owned: 0 });
  });

  it('grants app_user only what the app needs on each table', async () => {
    const grants = await owner.$queryRaw<{ table: string; privileges: string[] }[]>`
      SELECT c.relname AS "table",
             COALESCE(array_agg(g.privilege_type::text ORDER BY g.privilege_type) FILTER (WHERE g.privilege_type IS NOT NULL), '{}') AS "privileges"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      LEFT JOIN information_schema.role_table_grants g
        ON g.table_schema = 'public' AND g.table_name = c.relname AND g.grantee = 'app_user'
      WHERE c.relkind IN ('r', 'p')
      GROUP BY c.relname`;
    const byTable = Object.fromEntries(grants.map((g) => [g.table, g.privileges]));

    expect(byTable.audit_logs).toEqual(['INSERT', 'SELECT']);
    expect(byTable.punches).toEqual(['INSERT', 'SELECT']);
    expect(byTable.tenants).toEqual(['SELECT', 'UPDATE']);
    expect(byTable._prisma_migrations).toEqual([]);

    const fullAccess = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    const restricted = new Set(['audit_logs', 'punches', 'tenants', '_prisma_migrations']);
    const wrong = grants
      .filter((g) => !restricted.has(g.table) && JSON.stringify(g.privileges) !== JSON.stringify(fullAccess))
      .map((g) => `${g.table}: ${g.privileges.join(', ') || 'none'}`);
    expect(wrong).toEqual([]);
  });
});
