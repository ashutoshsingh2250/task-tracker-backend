import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant, type TenantTransaction } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient, seedTenantWithPunch } from './helpers.js';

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

    expect(tables.map((t) => t.table)).toEqual(expect.arrayContaining(['audit_logs', 'punches', 'tenants', 'users', 'user_imports']));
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
    expect(byTable.otp_codes).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.mfa_recovery_codes).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.audit_exports).toEqual(['INSERT', 'SELECT']);
    expect(byTable._prisma_migrations).toEqual([]);
    // Import plans are marked applied, never deleted.
    expect(byTable.user_imports).toEqual(['INSERT', 'SELECT', 'UPDATE']);

    // Active periods are opened and closed, never deleted.
    expect(byTable.user_active_periods).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    // Regularization requests are cancelled, never deleted.
    expect(byTable.regularization_requests).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    // Punch reviews and view events are append-only.
    expect(byTable.punch_reviews).toEqual(['INSERT', 'SELECT']);
    expect(byTable.attendance_view_events).toEqual(['INSERT', 'SELECT']);
    // Tasks are archived and statuses deactivated, never deleted; task activity is append-only.
    expect(byTable.tasks).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.task_statuses).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.task_activities).toEqual(['INSERT', 'SELECT']);
    expect(byTable.task_watchers).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    // Leave rows are changed, never deleted (migration 20261207120000_leave).
    expect(byTable.leave_types).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.leave_balances).toEqual(['INSERT', 'SELECT', 'UPDATE']);
    expect(byTable.leave_requests).toEqual(['INSERT', 'SELECT', 'UPDATE']);

    const fullAccess = ['DELETE', 'INSERT', 'SELECT', 'UPDATE'];
    const restricted = new Set([
      'audit_logs',
      'punches',
      'tenants',
      'otp_codes',
      'user_imports',
      'user_active_periods',
      'regularization_requests',
      'punch_reviews',
      'attendance_view_events',
      'tasks',
      'task_statuses',
      'task_activities',
      'task_watchers',
      'leave_types',
      'leave_balances',
      'leave_requests',
      'report_exports',
      'report_schedules',
      'audit_exports',
      '_prisma_migrations',
    ]);
    const wrong = grants
      .filter((g) => !restricted.has(g.table) && JSON.stringify(g.privileges) !== JSON.stringify(fullAccess))
      .map((g) => `${g.table}: ${g.privileges.join(', ') || 'none'}`);
    expect(wrong).toEqual([]);
  });

  it('has no policies besides tenant_isolation, except the read-only tenant directory for the owner', async () => {
    const policies = await owner.$queryRaw<
      { table: string; name: string; command: string; roles: string[]; using: string | null; check: string | null }[]
    >`
      SELECT c.relname AS "table", p.polname AS "name", p.polcmd::text AS "command",
             ARRAY(SELECT CASE WHEN r = 0 THEN 'public' ELSE pg_get_userbyid(r) END FROM unnest(p.polroles) AS r)::text[] AS "roles",
             pg_get_expr(p.polqual, p.polrelid) AS "using",
             pg_get_expr(p.polwithcheck, p.polrelid) AS "check"
      FROM pg_policy p
      JOIN pg_class c ON c.oid = p.polrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
      WHERE p.polname <> 'tenant_isolation'`;

    expect(policies).toEqual([
      {
        table: 'tenants',
        name: 'tenant_directory',
        command: 'r',
        roles: ['tasktracker_owner'],
        using: "(current_setting('app.tenant_directory'::text, true) = 'on'::text)",
        check: null,
      },
    ]);
  });

  it('constrains roles and role assignments (migration rbac_constraints)', async () => {
    const constraints = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT conname AS "name", pg_get_constraintdef(oid) AS "definition"
      FROM pg_constraint
      WHERE conname IN ('roles_system_key_check', 'role_assignments_scope_id_check')
      ORDER BY conname`;
    expect(constraints.map((c) => c.name)).toEqual(['role_assignments_scope_id_check', 'roles_system_key_check']);

    const [index] = await owner.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'role_assignments_unique_grant'`;
    expect(index.definition).toContain('UNIQUE');
    expect(index.definition).toContain('NULLS NOT DISTINCT');

    const scopes = await owner.$queryRaw<{ value: string }[]>`
      SELECT unnest(enum_range(NULL::"RoleScope"))::text AS "value"`;
    // ADD VALUE appends, so compare as a set; nothing sorts by RoleScope.
    expect(scopes.map((s) => s.value).sort()).toEqual(['DEPARTMENT', 'LEGAL_ENTITY', 'REPORTS', 'SELF', 'SITE', 'TEAM', 'TENANT']);
  });

  it('rejects a scopeId that does not fit the scope, and a duplicate tenant-scope assignment', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    await runInTenant(owner, tenant.id, async (tx) => {
      const role = await tx.role.findFirstOrThrow({ where: { systemKey: 'EMPLOYEE' } });
      await tx.roleAssignment.create({ data: { tenantId: tenant.id, userId: user.id, roleId: role.id, scope: 'TENANT' } });
    });
    const insert = (scope: string, scopeId: string | null) =>
      runInTenant(owner, tenant.id, async (tx) => {
        const role = await tx.role.findFirstOrThrow({ where: { systemKey: 'EMPLOYEE' } });
        await tx.$executeRaw`
          INSERT INTO role_assignments (id, "tenantId", "userId", "roleId", scope, "scopeId", "updatedAt")
          VALUES (gen_random_uuid(), ${tenant.id}::uuid, ${user.id}::uuid, ${role.id}::uuid, ${scope}::"RoleScope", ${scopeId}::uuid, now())`;
      });

    await expect(insert('TENANT', tenant.id)).rejects.toThrow(/role_assignments_scope_id_check/);
    await expect(insert('TEAM', null)).rejects.toThrow(/role_assignments_scope_id_check/);
    await expect(insert('REPORTS', tenant.id)).rejects.toThrow(/role_assignments_scope_id_check/);
    await expect(insert('TENANT', null)).rejects.toThrow(/role_assignments_unique_grant/);
    await expect(
      runInTenant(owner, tenant.id, (tx) => tx.role.create({ data: { tenantId: tenant.id, name: 'Fake system', isSystem: true } })),
    ).rejects.toThrow(/roles_system_key_check/);
  });

  it('makes org unit names unique among live siblings only (migration org_structure)', async () => {
    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('legal_entities_unique_name', 'sites_unique_name', 'departments_unique_name', 'teams_unique_name')
      ORDER BY c.relname`;
    expect(indexes.map((i) => i.name)).toEqual([
      'departments_unique_name',
      'legal_entities_unique_name',
      'sites_unique_name',
      'teams_unique_name',
    ]);
    for (const index of indexes) {
      expect(index.definition).toContain('UNIQUE');
      expect(index.definition).toContain('WHERE ("deletedAt" IS NULL)');
      expect(index.definition.includes('NULLS NOT DISTINCT')).toBe(index.name !== 'legal_entities_unique_name');
    }

    const [check] = await owner.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_constraintdef(oid) AS "definition" FROM pg_constraint WHERE conname = 'departments_parent_not_self_check'`;
    expect(check.definition).toContain('IS DISTINCT FROM');
  });

  it('rejects a live duplicate name and a self-parented department, and allows reusing a deactivated name', async () => {
    const { tenant } = await seedTenantWithPunch(owner);
    const department = (name: string, deletedAt: Date | null = null) =>
      runInTenant(owner, tenant.id, (tx) => tx.department.create({ data: { tenantId: tenant.id, name, deletedAt } }));

    const first = await department('Finance');
    await expect(department('Finance')).rejects.toThrow(/departments_unique_name|Unique constraint/);
    await department('Archive', new Date());
    await expect(department('Archive')).resolves.toMatchObject({ name: 'Archive' });
    await expect(
      runInTenant(owner, tenant.id, (tx) => tx.department.update({ where: { id: first.id }, data: { parentId: first.id } })),
    ).rejects.toThrow(/departments_parent_not_self_check/);
  });

  it('constrains attendance configuration (migration attendance_config)', async () => {
    const constraints = await owner.$queryRaw<{ name: string }[]>`
      SELECT conname AS "name" FROM pg_constraint
      WHERE conname IN ('shifts_timing_check', 'sites_attendance_policy_object_check', 'geofences_center_check',
                        'geofences_radius_check', 'shift_assignments_dates_check')
      ORDER BY conname`;
    expect(constraints.map((c) => c.name)).toEqual([
      'geofences_center_check',
      'geofences_radius_check',
      'shift_assignments_dates_check',
      'shifts_timing_check',
      'sites_attendance_policy_object_check',
    ]);

    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('shifts_unique_name', 'holidays_unique_scope_date', 'shifts_tenantId_name_key', 'shift_assignments_tenantId_shiftId_idx')
      ORDER BY c.relname`;
    const byName = Object.fromEntries(indexes.map((i) => [i.name, i.definition]));
    expect(Object.keys(byName).sort()).toEqual(['holidays_unique_scope_date', 'shift_assignments_tenantId_shiftId_idx', 'shifts_unique_name']);
    expect(byName.shifts_unique_name).toContain('UNIQUE');
    expect(byName.shifts_unique_name).toContain('WHERE ("deletedAt" IS NULL)');
    expect(byName.holidays_unique_scope_date).toContain('UNIQUE');
    expect(byName.holidays_unique_scope_date).toContain('NULLS NOT DISTINCT');
  });

  it('rejects invalid attendance rows, a duplicate holiday per scope and date, and allows reusing a deactivated shift name', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const site = await inTenant((tx) => tx.site.create({ data: { tenantId, name: 'Plant', timezone: 'UTC' } }));
    const shift = (data: { name?: string; startMinute?: number; endMinute?: number; breakMinutes?: number; deletedAt?: Date }) =>
      inTenant((tx) => tx.shift.create({ data: { tenantId, name: 'Day', startMinute: 540, endMinute: 1020, weeklyOff: [], ...data } }));

    await expect(shift({ name: 'Equal', startMinute: 600, endMinute: 600 })).rejects.toThrow(/shifts_timing_check/);
    await expect(shift({ name: 'Late', endMinute: 1440 })).rejects.toThrow(/shifts_timing_check/);
    await expect(shift({ name: 'Negative', breakMinutes: -1 })).rejects.toThrow(/shifts_timing_check/);
    const day = await shift({ name: 'Day', deletedAt: new Date() });
    await shift({ name: 'Day' });
    await expect(shift({ name: 'Day' })).rejects.toThrow(/shifts_unique_name|Unique constraint/);

    await expect(
      inTenant((tx) => tx.geofence.create({ data: { tenantId, siteId: site.id, name: 'Far', centerLat: 91, centerLng: 0 } })),
    ).rejects.toThrow(/geofences_center_check|numeric field overflow/);
    await expect(
      inTenant((tx) => tx.geofence.create({ data: { tenantId, siteId: site.id, name: 'Far', centerLat: 0, centerLng: -180.5 } })),
    ).rejects.toThrow(/geofences_center_check/);
    await expect(
      inTenant((tx) => tx.geofence.create({ data: { tenantId, siteId: site.id, name: 'Tiny', centerLat: 0, centerLng: 0, radiusM: 19 } })),
    ).rejects.toThrow(/geofences_radius_check/);
    await expect(inTenant((tx) => tx.site.update({ where: { id: site.id }, data: { attendancePolicy: [1, 2] } }))).rejects.toThrow(
      /sites_attendance_policy_object_check/,
    );

    await expect(
      inTenant((tx) =>
        tx.shiftAssignment.create({
          data: { tenantId, userId: user.id, shiftId: day.id, startDate: new Date('2030-01-10'), endDate: new Date('2030-01-09') },
        }),
      ),
    ).rejects.toThrow(/shift_assignments_dates_check/);

    const holiday = (siteId: string | null) =>
      inTenant((tx) => tx.holiday.create({ data: { tenantId, siteId, name: 'Holiday', date: new Date('2030-01-26') } }));
    await holiday(null);
    await holiday(site.id);
    await expect(holiday(null)).rejects.toThrow(/holidays_unique_scope_date|Unique constraint/);
    await expect(holiday(site.id)).rejects.toThrow(/holidays_unique_scope_date|Unique constraint/);
  });

  it('keeps import plans per tenant, applied plans without a file hash, and app_user cannot delete them (migrations user_admin and user_import_hash_retention)', async () => {
    const first = await seedTenantWithPunch(owner);
    const second = await seedTenantWithPunch(owner);
    const app = appClient({ poolSize: 1 });
    try {
      const plan = await runInTenant(app, first.tenant.id, (tx) =>
        tx.userImport.create({
          data: {
            tenantId: first.tenant.id,
            createdById: first.user.id,
            fileSha256: 'a'.repeat(64),
            rowCount: 1,
            errorCount: 0,
            expiresAt: new Date(Date.now() + 60_000),
          },
        }),
      );
      await expect(runInTenant(app, second.tenant.id, (tx) => tx.userImport.findMany())).resolves.toEqual([]);
      await expect(
        runInTenant(app, second.tenant.id, (tx) =>
          tx.userImport.create({
            data: {
              tenantId: first.tenant.id,
              createdById: first.user.id,
              fileSha256: 'b'.repeat(64),
              rowCount: 1,
              errorCount: 0,
              expiresAt: new Date(),
            },
          }),
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        runInTenant(app, first.tenant.id, (tx) => tx.userImport.update({ where: { id: plan.id }, data: { status: 'APPLIED' } })),
      ).rejects.toThrow(/user_imports_applied_without_hash/);
      await expect(
        runInTenant(app, first.tenant.id, (tx) =>
          tx.userImport.update({ where: { id: plan.id }, data: { status: 'APPLIED', fileSha256: null } }),
        ),
      ).resolves.toMatchObject({ status: 'APPLIED', fileSha256: null });
      await expect(
        runInTenant(app, first.tenant.id, (tx) => tx.userImport.delete({ where: { id: plan.id } })),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await app.$disconnect();
    }
  });

  it('defines tenant_id_for_slug as a narrow SECURITY DEFINER function that only app_user can run', async () => {
    const [fn] = await owner.$queryRaw<
      {
        owner: string;
        securityDefiner: boolean;
        config: string[] | null;
        args: string;
        returns: string;
        publicCanRun: boolean;
        executeGrantees: string[];
        policyRoles: string[];
      }[]
    >`
      SELECT pg_get_userbyid(p.proowner) AS "owner",
             p.prosecdef AS "securityDefiner",
             p.proconfig AS "config",
             pg_get_function_identity_arguments(p.oid) AS "args",
             pg_get_function_result(p.oid) AS "returns",
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicCanRun",
             ARRAY(SELECT DISTINCT pg_get_userbyid(a.grantee) FROM aclexplode(p.proacl) a
                   WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner ORDER BY 1)::text[] AS "executeGrantees",
             ARRAY(SELECT pg_get_userbyid(r) FROM pg_policy pol, unnest(pol.polroles) AS r
                   WHERE pol.polname = 'tenant_directory')::text[] AS "policyRoles"
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
      WHERE p.proname = 'tenant_id_for_slug'`;

    expect(fn).toEqual({
      owner: 'tasktracker_owner',
      securityDefiner: true,
      config: ['search_path=pg_catalog, public'],
      args: 'p_slug text',
      returns: 'uuid',
      publicCanRun: false,
      executeGrantees: ['app_user'],
      policyRoles: ['tasktracker_owner'],
    });
    expect(fn.policyRoles).toEqual([fn.owner]);

    const definers = await owner.$queryRaw<{ name: string }[]>`
      SELECT p.proname AS "name" FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
      WHERE p.prosecdef
      ORDER BY p.proname`;
    expect(definers).toEqual([{ name: 'active_tenant_ids' }, { name: 'audit_export_transition' }, { name: 'report_export_transition' }, { name: 'report_schedule_claim' }, { name: 'tenant_id_for_slug' }]);
  });

  it('defines active_tenant_ids as a SECURITY DEFINER function that only app_user can run, listing active tenants only (migration attendance_punch)', async () => {
    const [fn] = await owner.$queryRaw<
      { owner: string; securityDefiner: boolean; config: string[] | null; args: string; returns: string; publicCanRun: boolean; executeGrantees: string[] }[]
    >`
      SELECT pg_get_userbyid(p.proowner) AS "owner",
             p.prosecdef AS "securityDefiner",
             p.proconfig AS "config",
             pg_get_function_identity_arguments(p.oid) AS "args",
             pg_get_function_result(p.oid) AS "returns",
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicCanRun",
             ARRAY(SELECT DISTINCT pg_get_userbyid(a.grantee) FROM aclexplode(p.proacl) a
                   WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner ORDER BY 1)::text[] AS "executeGrantees"
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace AND n.nspname = 'public'
      WHERE p.proname = 'active_tenant_ids'`;
    expect(fn).toEqual({
      owner: 'tasktracker_owner',
      securityDefiner: true,
      config: ['search_path=pg_catalog, public'],
      args: '',
      returns: 'SETOF uuid',
      publicCanRun: false,
      executeGrantees: ['app_user'],
    });

    const active = await seedTenantWithPunch(owner);
    const suspended = await seedTenantWithPunch(owner);
    await runInTenant(owner, suspended.tenant.id, (tx) => tx.tenant.update({ where: { id: suspended.tenant.id }, data: { status: 'SUSPENDED' } }));
    const app = appClient({ poolSize: 1 });
    try {
      const ids = (await app.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM public.active_tenant_ids() AS id`).map((r) => r.id);
      expect(ids).toContain(active.tenant.id);
      expect(ids).not.toContain(suspended.tenant.id);
      // The directory setting does not outlive the call.
      expect(await app.$queryRaw<{ tenants: number }[]>`SELECT count(*)::int AS tenants FROM tenants`).toEqual([{ tenants: 0 }]);
    } finally {
      await app.$disconnect();
    }
  });

  it('constrains punches and attendance days (migrations attendance_punch and attendance_day_punch_count)', async () => {
    const constraints = await owner.$queryRaw<{ name: string; table: string }[]>`
      SELECT conname AS "name", conrelid::regclass::text AS "table" FROM pg_constraint
      WHERE conname IN ('punches_position_check', 'punches_measurements_check', 'punches_rejection_check',
                        'attendance_days_minutes_check', 'attendance_days_shift_snapshot_check', 'attendance_days_punch_count_check',
                        'punches_siteId_fkey', 'attendance_days_shiftId_fkey')
      ORDER BY conname`;
    expect(constraints.map((c) => c.name)).toEqual([
      'attendance_days_minutes_check',
      'attendance_days_punch_count_check',
      'attendance_days_shiftId_fkey',
      'attendance_days_shift_snapshot_check',
      'punches_measurements_check',
      'punches_position_check',
      'punches_rejection_check',
      'punches_siteId_fkey',
    ]);
    const restrict = await owner.$queryRaw<{ name: string; onDelete: string; onUpdate: string }[]>`
      SELECT conname AS "name", confdeltype::text AS "onDelete", confupdtype::text AS "onUpdate" FROM pg_constraint
      WHERE conname IN ('punches_siteId_fkey', 'attendance_days_shiftId_fkey') ORDER BY conname`;
    // r = RESTRICT: deleting a site or shift never rewrites a punch (append-only) or a stored day.
    expect(restrict.map((r) => r.onDelete)).toEqual(['r', 'r']);

    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('punches_selfieKey_key', 'punches_tenantId_userId_workDate_idx')
      ORDER BY c.relname`;
    expect(indexes.map((i) => i.name)).toEqual(['punches_selfieKey_key', 'punches_tenantId_userId_workDate_idx']);
    expect(indexes[0].definition).toContain('UNIQUE');

    const enums = await owner.$queryRaw<{ type: string; labels: string[] }[]>`
      SELECT t.typname AS "type", array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS "labels"
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname IN ('AttendanceStatus', 'PunchRejectionReason')
      GROUP BY t.typname ORDER BY t.typname`;
    expect(enums).toEqual([
      { type: 'AttendanceStatus', labels: ['PRESENT', 'ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKOFF', 'INCOMPLETE', 'HALF_DAY', 'REGULARIZATION_PENDING'] },
      { type: 'PunchRejectionReason', labels: ['OUTSIDE_GEOFENCE', 'NO_ACTIVE_GEOFENCE'] },
    ]);
  });

  it('rejects invalid punch and attendance day rows, and app_user cannot update or delete a punch', async () => {
    const { tenant, user, punch } = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const base = { tenantId, userId: user.id, type: 'IN' as const, lat: '18.520400', lng: '73.856700', withinGeofence: true, source: 'WEB' as const };

    await expect(inTenant((tx) => tx.punch.create({ data: { ...base, status: 'ACCEPTED', accuracyM: -1 } }))).rejects.toThrow(/punches_measurements_check/);
    await expect(inTenant((tx) => tx.punch.create({ data: { ...base, status: 'ACCEPTED', distanceM: -0.5 } }))).rejects.toThrow(/punches_measurements_check/);
    await expect(inTenant((tx) => tx.punch.create({ data: { ...base, status: 'REJECTED' } }))).rejects.toThrow(/punches_rejection_check/);
    await expect(
      inTenant((tx) => tx.punch.create({ data: { ...base, status: 'FLAGGED', rejectionReason: 'OUTSIDE_GEOFENCE' } })),
    ).rejects.toThrow(/punches_rejection_check/);
    await inTenant((tx) => tx.punch.create({ data: { ...base, status: 'REJECTED', rejectionReason: 'NO_ACTIVE_GEOFENCE', withinGeofence: false } }));
    const selfieKey = `tenants/${tenantId}/selfies/${user.id}/${'0'.repeat(8)}-0000-4000-8000-${'0'.repeat(12)}.jpg`;
    await inTenant((tx) => tx.punch.create({ data: { ...base, status: 'ACCEPTED', selfieKey } }));
    await expect(inTenant((tx) => tx.punch.create({ data: { ...base, status: 'ACCEPTED', selfieKey } }))).rejects.toThrow(
      /punches_selfieKey_key|Unique constraint/,
    );

    const day = (data: Record<string, unknown>) =>
      inTenant((tx) => tx.attendanceDay.create({ data: { tenantId, userId: user.id, workDate: new Date('2030-02-01'), status: 'PRESENT', computedAt: new Date(), ...data } }));
    await expect(day({ workedMinutes: -1 })).rejects.toThrow(/attendance_days_minutes_check/);
    await expect(day({ breakMinutes: -1 })).rejects.toThrow(/attendance_days_minutes_check/);
    await expect(day({ punchCount: -1 })).rejects.toThrow(/attendance_days_punch_count_check/);
    // A shift snapshot is all or nothing.
    await expect(day({ shiftStartMinute: 540 })).rejects.toThrow(/attendance_days_shift_snapshot_check/);

    const app = appClient({ poolSize: 1 });
    try {
      await expect(
        runInTenant(app, tenantId, (tx) => tx.punch.update({ where: { id: punch.id }, data: { status: 'FLAGGED' } })),
      ).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.punch.delete({ where: { id: punch.id } }))).rejects.toThrow(/permission denied/);
    } finally {
      await app.$disconnect();
    }
  });

  it('adds day finalization, review flags, user active periods, and recompute requests (migration attendance_day_finalization)', async () => {
    const columns = await owner.$queryRaw<{ column: string; type: string; nullable: string; default: string | null }[]>`
      SELECT table_name || '.' || column_name AS "column", udt_name AS "type", is_nullable AS "nullable", column_default AS "default"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (table_name = 'user_active_periods'
          OR (table_name = 'users' AND column_name IN ('activeSince', 'deactivatedAt'))
          OR (table_name = 'attendance_days' AND column_name IN ('finalizedAt', 'reviewFlags')))
      ORDER BY 1`;
    expect(columns).toEqual([
      { column: 'attendance_days.finalizedAt', type: 'timestamptz', nullable: 'YES', default: null },
      { column: 'attendance_days.reviewFlags', type: '_AttendanceReviewFlag', nullable: 'YES', default: `ARRAY[]::"AttendanceReviewFlag"[]` },
      { column: 'user_active_periods.endedAt', type: 'timestamptz', nullable: 'YES', default: null },
      { column: 'user_active_periods.id', type: 'uuid', nullable: 'NO', default: null },
      { column: 'user_active_periods.startedAt', type: 'timestamptz', nullable: 'NO', default: null },
      { column: 'user_active_periods.tenantId', type: 'uuid', nullable: 'NO', default: null },
      { column: 'user_active_periods.userId', type: 'uuid', nullable: 'NO', default: null },
    ]);

    const [openIndex] = await owner.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_indexdef(i.indexrelid) AS "definition" FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'user_active_periods_one_open_key'`;
    expect(openIndex.definition).toBe(
      'CREATE UNIQUE INDEX user_active_periods_one_open_key ON public.user_active_periods USING btree ("userId") WHERE ("endedAt" IS NULL)',
    );

    const enums = await owner.$queryRaw<{ labels: string[] }[]>`
      SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS "labels"
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'AttendanceReviewFlag'`;
    // PUNCH_REJECTED_ON_REVIEW comes from migration attendance_review.
    expect(enums).toEqual([{ labels: ['WORKED_ON_LEAVE', 'WORKED_ON_HOLIDAY', 'WORKED_ON_WEEKOFF', 'PUNCH_REJECTED_ON_REVIEW'] }]);

    const constraints = await owner.$queryRaw<{ name: string; onDelete: string | null }[]>`
      SELECT conname AS "name", NULLIF(confdeltype::text, ' ') AS "onDelete" FROM pg_constraint
      WHERE conname LIKE 'attendance_recompute_requests_%' OR conname LIKE 'user_active_periods_%' OR conname LIKE 'users_deactivated%'
      ORDER BY conname`;
    expect(constraints).toEqual([
      { name: 'attendance_recompute_requests_dates_check', onDelete: null },
      { name: 'attendance_recompute_requests_pkey', onDelete: null },
      { name: 'attendance_recompute_requests_reason_check', onDelete: null },
      { name: 'attendance_recompute_requests_scope_check', onDelete: null },
      { name: 'attendance_recompute_requests_siteId_fkey', onDelete: 'r' },
      { name: 'attendance_recompute_requests_tenantId_fkey', onDelete: 'r' },
      { name: 'attendance_recompute_requests_userId_fkey', onDelete: 'r' },
      { name: 'user_active_periods_dates_check', onDelete: null },
      { name: 'user_active_periods_pkey', onDelete: null },
      { name: 'user_active_periods_tenantId_fkey', onDelete: 'r' },
      { name: 'user_active_periods_userId_fkey', onDelete: 'r' },
    ]);

    const tables = await owner.$queryRaw<{ table: string; enabled: boolean; forced: boolean; policies: number; privileges: string[] }[]>`
      SELECT c.relname AS "table", c.relrowsecurity AS "enabled", c.relforcerowsecurity AS "forced",
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS "policies",
             ARRAY(SELECT g.privilege_type::text FROM information_schema.role_table_grants g
                   WHERE g.table_schema = 'public' AND g.table_name = c.relname AND g.grantee = 'app_user'
                   ORDER BY g.privilege_type) AS "privileges"
      FROM pg_class c WHERE c.relname IN ('attendance_recompute_requests', 'user_active_periods', 'users', 'audit_logs') AND c.relkind = 'r'
      ORDER BY c.relname`;
    expect(tables).toEqual([
      { table: 'attendance_recompute_requests', enabled: true, forced: true, policies: 1, privileges: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'] },
      { table: 'audit_logs', enabled: true, forced: true, policies: 1, privileges: ['INSERT', 'SELECT'] },
      // Periods are opened and closed, never deleted.
      { table: 'user_active_periods', enabled: true, forced: true, policies: 1, privileges: ['INSERT', 'SELECT', 'UPDATE'] },
      // The backfill lifts FORCE on users and audit_logs too, and restores it.
      { table: 'users', enabled: true, forced: true, policies: 1, privileges: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'] },
    ]);
  });

  it('rejects an empty or reversed period and a second open period; app_user cannot delete periods and works its own tenant only', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const start = new Date('2030-03-01T09:00:00Z');
    const period = (data: { startedAt?: Date; endedAt?: Date | null }) =>
      runInTenant(owner, tenantId, (tx) => tx.userActivePeriod.create({ data: { tenantId, userId: user.id, startedAt: start, ...data } }));

    await expect(period({ endedAt: start })).rejects.toThrow(/user_active_periods_dates_check/);
    await expect(period({ endedAt: new Date('2030-02-28T09:00:00Z') })).rejects.toThrow(/user_active_periods_dates_check/);
    await period({ endedAt: new Date('2030-03-02T09:00:00Z') });
    await period({ startedAt: new Date('2030-03-03T09:00:00Z') });
    await expect(period({ startedAt: new Date('2030-03-04T09:00:00Z') })).rejects.toThrow(/user_active_periods_one_open_key|Unique constraint/);

    const app = appClient({ poolSize: 1 });
    try {
      const open = await runInTenant(app, tenantId, (tx) => tx.userActivePeriod.findFirstOrThrow({ where: { userId: user.id, endedAt: null } }));
      await runInTenant(app, tenantId, (tx) => tx.userActivePeriod.update({ where: { id: open.id }, data: { endedAt: new Date('2030-03-05T09:00:00Z') } }));
      await runInTenant(app, tenantId, (tx) => tx.userActivePeriod.create({ data: { tenantId, userId: user.id, startedAt: new Date('2030-03-06T09:00:00Z') } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.userActivePeriod.delete({ where: { id: open.id } }))).rejects.toThrow(/permission denied/);
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.userActivePeriod.findMany({ where: { userId: user.id } }))).toEqual([]);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.userActivePeriod.create({ data: { tenantId, userId: user.id, startedAt: new Date('2030-04-01T09:00:00Z') } })),
      ).rejects.toThrow(/row-level security/);
      expect(await runInTenant(app, tenantId, (tx) => tx.userActivePeriod.count({ where: { userId: user.id } }))).toBe(3);
    } finally {
      await app.$disconnect();
    }
  });

  it('adds regularization requests and punches without a position (migration regularization_requests)', async () => {
    const columns = await owner.$queryRaw<{ column: string; type: string; nullable: string; default: string | null }[]>`
      SELECT table_name || '.' || column_name AS "column", udt_name AS "type", is_nullable AS "nullable", column_default AS "default"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'punches' AND column_name IN ('occurredAt', 'regularizationRequestId', 'lat', 'lng', 'withinGeofence'))
          OR (table_name = 'regularization_requests' AND column_name IN ('correctionType', 'proposedIn', 'proposedOut', 'punchType', 'requestedTime')))
      ORDER BY 1`;
    expect(columns).toEqual([
      { column: 'punches.lat', type: 'numeric', nullable: 'YES', default: null },
      { column: 'punches.lng', type: 'numeric', nullable: 'YES', default: null },
      { column: 'punches.occurredAt', type: 'timestamptz', nullable: 'NO', default: 'CURRENT_TIMESTAMP' },
      { column: 'punches.regularizationRequestId', type: 'uuid', nullable: 'YES', default: null },
      { column: 'punches.withinGeofence', type: 'bool', nullable: 'YES', default: null },
      { column: 'regularization_requests.correctionType', type: 'RegularizationCorrectionType', nullable: 'NO', default: null },
      { column: 'regularization_requests.proposedIn', type: 'timestamptz', nullable: 'NO', default: null },
      { column: 'regularization_requests.proposedOut', type: 'timestamptz', nullable: 'NO', default: null },
      // Deprecated, nullable until a later release drops them.
      { column: 'regularization_requests.punchType', type: 'PunchType', nullable: 'YES', default: null },
      { column: 'regularization_requests.requestedTime', type: 'timestamptz', nullable: 'YES', default: null },
    ]);

    const constraints = await owner.$queryRaw<{ name: string; onDelete: string | null }[]>`
      SELECT conname AS "name", NULLIF(confdeltype::text, ' ') AS "onDelete" FROM pg_constraint
      WHERE conname IN ('punches_occurred_at_check', 'punches_source_check', 'punches_regularizationRequestId_fkey')
         OR (conrelid = 'regularization_requests'::regclass AND contype = 'c')
      ORDER BY conname`;
    expect(constraints).toEqual([
      { name: 'punches_occurred_at_check', onDelete: null },
      { name: 'punches_regularizationRequestId_fkey', onDelete: 'r' },
      { name: 'punches_source_check', onDelete: null },
      { name: 'regularization_requests_decision_check', onDelete: null },
      { name: 'regularization_requests_not_self_reviewed_check', onDelete: null },
      { name: 'regularization_requests_reason_check', onDelete: null },
      // Added by regularization_supersession.
      { name: 'regularization_requests_superseded_check', onDelete: null },
      { name: 'regularization_requests_times_check', onDelete: null },
    ]);

    const [openIndex] = await owner.$queryRaw<{ definition: string }[]>`
      SELECT pg_get_indexdef(i.indexrelid) AS "definition" FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relname = 'regularization_requests_one_open_key'`;
    expect(openIndex.definition).toBe(
      `CREATE UNIQUE INDEX regularization_requests_one_open_key ON public.regularization_requests USING btree ("userId", "workDate") WHERE (status = 'PENDING'::"ApprovalStatus")`,
    );

    const [trigger] = await owner.$queryRaw<{ name: string; timing: string; fn: string; publicCanRun: boolean; securityDefiner: boolean }[]>`
      SELECT tg.tgname AS "name", CASE WHEN tg.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END AS "timing", p.proname AS "fn",
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicCanRun",
             p.prosecdef AS "securityDefiner"
      FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
      WHERE tg.tgrelid = 'punches'::regclass AND NOT tg.tgisinternal`;
    expect(trigger).toEqual({ name: 'punches_set_occurred_at', timing: 'BEFORE', fn: 'punches_set_occurred_at', publicCanRun: false, securityDefiner: false });

    const enums = await owner.$queryRaw<{ labels: string[] }[]>`
      SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS "labels"
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'RegularizationCorrectionType'`;
    expect(enums).toEqual([{ labels: ['MISSED_IN', 'MISSED_OUT', 'WRONG_TIMES', 'MISSED_BOTH'] }]);

    const tables = await owner.$queryRaw<{ table: string; enabled: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relname AS "table", c.relrowsecurity AS "enabled", c.relforcerowsecurity AS "forced",
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS "policies"
      FROM pg_class c WHERE c.relname IN ('punches', 'regularization_requests') AND c.relkind = 'r'
      ORDER BY c.relname`;
    // The occurredAt backfill lifts FORCE on punches and restores it.
    expect(tables).toEqual([
      { table: 'punches', enabled: true, forced: true, policies: 1 },
      { table: 'regularization_requests', enabled: true, forced: true, policies: 1 },
    ]);
  });

  it('rejects invalid regularization requests and punches; app_user cannot delete a request and works its own tenant only', async () => {
    const { tenant, user, punch } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const valid = {
      tenantId,
      userId: user.id,
      workDate: new Date('2030-05-06'),
      correctionType: 'MISSED_BOTH' as const,
      proposedIn: new Date('2030-05-06T03:30:00Z'),
      proposedOut: new Date('2030-05-06T12:30:00Z'),
      reason: 'Forgot to punch at the gate',
    };
    const request = (data: Record<string, unknown>) => inTenant((tx) => tx.regularizationRequest.create({ data: { ...valid, ...data } }));

    await expect(request({ reason: 'Too short' })).rejects.toThrow(/regularization_requests_reason_check/);
    await expect(request({ reason: `   ${'x'.repeat(8)}   ` })).rejects.toThrow(/regularization_requests_reason_check/);
    await expect(request({ reason: 'x'.repeat(501) })).rejects.toThrow(/regularization_requests_reason_check/);
    await expect(request({ proposedOut: valid.proposedIn })).rejects.toThrow(/regularization_requests_times_check/);
    await expect(request({ proposedOut: new Date('2030-05-07T03:30:00Z') })).rejects.toThrow(/regularization_requests_times_check/);
    await expect(request({ status: 'APPROVED' })).rejects.toThrow(/regularization_requests_decision_check/);
    await expect(request({ status: 'REJECTED', reviewedAt: new Date(), reviewNote: 'no' })).rejects.toThrow(/regularization_requests_decision_check/);
    await expect(request({ status: 'CANCELLED', reviewedAt: new Date() })).rejects.toThrow(/regularization_requests_decision_check/);
    await expect(request({ status: 'APPROVED', reviewedAt: new Date(), reviewNote: 'x'.repeat(501) })).rejects.toThrow(/regularization_requests_decision_check/);
    await expect(request({ status: 'APPROVED', reviewedAt: new Date(), reviewerId: user.id })).rejects.toThrow(/regularization_requests_not_self_reviewed_check/);
    const open = await request({});
    await expect(request({})).rejects.toThrow(/regularization_requests_one_open_key|Unique constraint/);
    await request({ status: 'CANCELLED' });

    const regularization = { tenantId, userId: user.id, type: 'IN' as const, status: 'ACCEPTED' as const, source: 'REGULARIZATION' as const, workDate: valid.workDate };
    const occurredAt = new Date('2030-05-06T03:30:00Z');
    const insert = (data: Record<string, unknown>) => inTenant((tx) => tx.punch.create({ data: { ...regularization, occurredAt, ...data } }));
    const saved = await insert({ regularizationRequestId: open.id });
    expect(saved.occurredAt).toEqual(occurredAt);
    expect(saved.lat).toBeNull();
    await expect(insert({})).rejects.toThrow(/punches_source_check/);
    await expect(insert({ regularizationRequestId: open.id, lat: '18.520400', lng: '73.856700', withinGeofence: true })).rejects.toThrow(/punches_source_check/);
    await expect(insert({ regularizationRequestId: open.id, status: 'FLAGGED', flags: ['LOW_ACCURACY'] })).rejects.toThrow(/punches_source_check/);
    await expect(insert({ regularizationRequestId: open.id, workDate: null })).rejects.toThrow(/punches_source_check/);
    await expect(insert({ regularizationRequestId: open.id, deviceId: 'phone-1' })).rejects.toThrow(/punches_source_check/);

    const device = { tenantId, userId: user.id, type: 'IN' as const, status: 'ACCEPTED' as const, source: 'WEB' as const };
    await expect(inTenant((tx) => tx.punch.create({ data: { ...device, withinGeofence: true } }))).rejects.toThrow(/punches_source_check/);
    await expect(inTenant((tx) => tx.punch.create({ data: { ...device, lat: '18.520400', withinGeofence: true } }))).rejects.toThrow(/punches_source_check/);
    await expect(inTenant((tx) => tx.punch.create({ data: { ...device, lat: '18.520400', lng: '73.856700' } }))).rejects.toThrow(/punches_source_check/);
    await expect(
      inTenant((tx) => tx.punch.create({ data: { ...device, lat: '18.520400', lng: '73.856700', withinGeofence: true, regularizationRequestId: open.id } })),
    ).rejects.toThrow(/punches_source_check/);
    // A device punch happened when the server received it, whatever the insert says.
    const serverTime = new Date('2030-05-06T04:00:00Z');
    const fromDevice = await inTenant((tx) =>
      tx.punch.create({ data: { ...device, lat: '18.520400', lng: '73.856700', withinGeofence: true, serverTime, occurredAt: new Date('2030-05-06T01:00:00Z') } }),
    );
    expect(fromDevice.occurredAt).toEqual(serverTime);
    expect((await inTenant((tx) => tx.punch.findUniqueOrThrow({ where: { id: punch.id } }))).occurredAt).toEqual(punch.serverTime);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, tenantId, (tx) => tx.regularizationRequest.update({ where: { id: open.id }, data: { status: 'CANCELLED' } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.regularizationRequest.delete({ where: { id: open.id } }))).rejects.toThrow(/permission denied/);
      // Punches stay insert-only for the app, regularization punches included.
      await expect(runInTenant(app, tenantId, (tx) => tx.punch.update({ where: { id: saved.id }, data: { occurredAt: new Date() } }))).rejects.toThrow(/permission denied/);
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.regularizationRequest.findMany({ where: { id: open.id } }))).toEqual([]);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.regularizationRequest.create({ data: { ...valid, workDate: new Date('2030-05-08') } })),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await app.$disconnect();
    }
  });

  it('rejects invalid recompute requests; app_user works its own tenant only', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const site = await inTenant((tx) => tx.site.create({ data: { tenantId, name: 'Request site', timezone: 'Asia/Kolkata' } }));
    const request = (data: Record<string, unknown>) =>
      inTenant((tx) =>
        tx.attendanceRecomputeRequest.create({
          data: { tenantId, fromDate: new Date('2030-03-01'), toDate: new Date('2030-03-02'), reason: 'holiday.created', ...data },
        }),
      );

    await expect(request({ userId: user.id, siteId: site.id })).rejects.toThrow(/attendance_recompute_requests_scope_check/);
    await expect(request({ fromDate: new Date('2030-03-03') })).rejects.toThrow(/attendance_recompute_requests_dates_check/);
    await expect(request({ toDate: new Date('2031-04-06') })).rejects.toThrow(/attendance_recompute_requests_dates_check/);
    await expect(request({ reason: '' })).rejects.toThrow(/attendance_recompute_requests_reason_check/);

    const app = appClient({ poolSize: 1 });
    try {
      const mine = await runInTenant(app, tenantId, (tx) =>
        tx.attendanceRecomputeRequest.create({ data: { tenantId, siteId: site.id, fromDate: new Date('2030-03-01'), toDate: new Date('2030-03-01'), reason: 'test' } }),
      );
      await runInTenant(app, tenantId, (tx) => tx.attendanceRecomputeRequest.update({ where: { id: mine.id }, data: { cursorUserId: user.id } }));
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.attendanceRecomputeRequest.findMany({ where: { id: mine.id } }))).toEqual([]);
      await expect(
        runInTenant(app, other.tenant.id, (tx) =>
          tx.attendanceRecomputeRequest.create({ data: { tenantId, fromDate: new Date('2030-03-01'), toDate: new Date('2030-03-01'), reason: 'test' } }),
        ),
      ).rejects.toThrow(/row-level security/);
      await runInTenant(app, tenantId, (tx) => tx.attendanceRecomputeRequest.delete({ where: { id: mine.id } }));
    } finally {
      await app.$disconnect();
    }
  });

  it('adds append-only punch reviews and view events with forced RLS (migration attendance_review)', async () => {
    const tables = await owner.$queryRaw<{ table: string; enabled: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relname AS "table", c.relrowsecurity AS "enabled", c.relforcerowsecurity AS "forced",
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS "policies"
      FROM pg_class c WHERE c.relname IN ('punch_reviews', 'attendance_view_events') AND c.relkind = 'r'
      ORDER BY c.relname`;
    expect(tables).toEqual([
      { table: 'attendance_view_events', enabled: true, forced: true, policies: 1 },
      { table: 'punch_reviews', enabled: true, forced: true, policies: 1 },
    ]);

    const constraints = await owner.$queryRaw<{ name: string; onDelete: string | null }[]>`
      SELECT conname AS "name", CASE WHEN contype = 'f' THEN confdeltype::text END AS "onDelete"
      FROM pg_constraint
      WHERE conrelid IN ('punch_reviews'::regclass, 'attendance_view_events'::regclass) AND contype IN ('c', 'f')
      ORDER BY conname`;
    expect(constraints).toEqual([
      { name: 'attendance_view_events_tenantId_fkey', onDelete: 'r' },
      { name: 'attendance_view_events_viewerId_fkey', onDelete: 'r' },
      { name: 'punch_reviews_comment_check', onDelete: null },
      { name: 'punch_reviews_not_self_reviewed_check', onDelete: null },
      { name: 'punch_reviews_punchId_userId_fkey', onDelete: 'r' },
      { name: 'punch_reviews_reviewerId_fkey', onDelete: 'r' },
      { name: 'punch_reviews_tenantId_fkey', onDelete: 'r' },
      { name: 'punch_reviews_userId_fkey', onDelete: 'r' },
    ]);

    const [flag] = await owner.$queryRaw<{ last: string }[]>`
      SELECT e.enumlabel AS "last" FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid
      WHERE t.typname = 'AttendanceReviewFlag' ORDER BY e.enumsortorder DESC LIMIT 1`;
    expect(flag).toEqual({ last: 'PUNCH_REJECTED_ON_REVIEW' });

    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('punch_reviews_punchId_key', 'punches_id_userId_key', 'punches_flagged_serverTime_idx')
      ORDER BY c.relname`;
    expect(indexes).toEqual([
      { name: 'punch_reviews_punchId_key', definition: 'CREATE UNIQUE INDEX "punch_reviews_punchId_key" ON public.punch_reviews USING btree ("punchId")' },
      {
        name: 'punches_flagged_serverTime_idx',
        definition: `CREATE INDEX "punches_flagged_serverTime_idx" ON public.punches USING btree ("tenantId", "serverTime") WHERE (status = 'FLAGGED'::"PunchStatus")`,
      },
      { name: 'punches_id_userId_key', definition: 'CREATE UNIQUE INDEX "punches_id_userId_key" ON public.punches USING btree (id, "userId")' },
    ]);

    const enums = await owner.$queryRaw<{ type: string; labels: string[] }[]>`
      SELECT t.typname AS "type", array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS "labels"
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname IN ('PunchReviewDecision', 'AttendanceViewKind')
      GROUP BY t.typname ORDER BY t.typname`;
    expect(enums).toEqual([
      { type: 'AttendanceViewKind', labels: ['SELFIE', 'MAP'] },
      { type: 'PunchReviewDecision', labels: ['ACKNOWLEDGED', 'REJECTED'] },
    ]);
  });

  it("rejects invalid reviews; app_user cannot change or delete reviews or view events and works its own tenant only", async () => {
    const { tenant, user, punch } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const reviewer = await inTenant((tx) => tx.user.create({ data: { tenantId, email: `reviewer-${randomUUID().slice(0, 8)}@example.test`, name: 'Test reviewer' } }));
    const secondPunch = await inTenant((tx) =>
      tx.punch.create({
        data: { tenantId, userId: user.id, type: 'OUT', lat: '18.520400', lng: '73.856700', withinGeofence: true, status: 'FLAGGED', flags: ['LOW_ACCURACY'], source: 'WEB' },
      }),
    );
    const valid = { tenantId, punchId: punch.id, userId: user.id, reviewerId: reviewer.id, decision: 'ACKNOWLEDGED' as const, comment: 'Checked the gate log' };
    const review = (data: Record<string, unknown>) => inTenant((tx) => tx.punchReview.create({ data: { ...valid, ...data } }));

    await expect(review({ comment: 'no' })).rejects.toThrow(/punch_reviews_comment_check/);
    await expect(review({ comment: '   ok   ' })).rejects.toThrow(/punch_reviews_comment_check/);
    await expect(review({ comment: 'x'.repeat(501) })).rejects.toThrow(/punch_reviews_comment_check/);
    await expect(review({ reviewerId: user.id })).rejects.toThrow(/punch_reviews_not_self_reviewed_check/);
    // The review's userId must be the punch's owner.
    await expect(review({ userId: reviewer.id, reviewerId: user.id })).rejects.toThrow(/punch_reviews_punchId_userId_fkey|Foreign key constraint/);
    const saved = await review({});
    await expect(review({ decision: 'REJECTED' })).rejects.toThrow(/punch_reviews_punchId_key|Unique constraint/);

    const app = appClient({ poolSize: 1 });
    try {
      const second = await runInTenant(app, tenantId, (tx) => tx.punchReview.create({ data: { ...valid, punchId: secondPunch.id, decision: 'REJECTED' } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.punchReview.update({ where: { id: saved.id }, data: { decision: 'REJECTED' } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.punchReview.delete({ where: { id: second.id } }))).rejects.toThrow(/permission denied/);
      const view = await runInTenant(app, tenantId, (tx) => tx.attendanceViewEvent.create({ data: { tenantId, viewerId: reviewer.id, kind: 'SELFIE', createdAt: new Date() } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.attendanceViewEvent.update({ where: { id: view.id }, data: { kind: 'MAP' } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.attendanceViewEvent.delete({ where: { id: view.id } }))).rejects.toThrow(/permission denied/);

      expect(await runInTenant(app, other.tenant.id, (tx) => tx.punchReview.findMany({ where: { id: saved.id } }))).toEqual([]);
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.attendanceViewEvent.findMany({ where: { id: view.id } }))).toEqual([]);
      expect([await app.punchReview.count(), await app.attendanceViewEvent.count()]).toEqual([0, 0]);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.punchReview.create({ data: { ...valid, punchId: other.punch.id, userId: other.user.id } })),
      ).rejects.toThrow(/row-level security/);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.attendanceViewEvent.create({ data: { tenantId, viewerId: reviewer.id, kind: 'MAP', createdAt: new Date() } })),
      ).rejects.toThrow(/row-level security/);
    } finally {
      await app.$disconnect();
    }
  });

  it('links a superseded approval to its replacement, one in force per date, with forced RLS (migration regularization_supersession)', async () => {
    const columns = await owner.$queryRaw<{ type: string; nullable: string; default: string | null }[]>`
      SELECT udt_name AS "type", is_nullable AS "nullable", column_default AS "default" FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'regularization_requests' AND column_name = 'supersededByRequestId'`;
    expect(columns).toEqual([{ type: 'uuid', nullable: 'YES', default: null }]);

    const constraints = await owner.$queryRaw<{ name: string; onDelete: string | null; references: string | null }[]>`
      SELECT conname AS "name", CASE WHEN contype = 'f' THEN confdeltype::text END AS "onDelete", confrelid::regclass::text AS "references"
      FROM pg_constraint WHERE conname IN ('regularization_requests_superseded_check', 'regularization_requests_supersededByRequestId_fkey')
      ORDER BY conname`;
    expect(constraints).toEqual([
      { name: 'regularization_requests_supersededByRequestId_fkey', onDelete: 'r', references: 'regularization_requests' },
      { name: 'regularization_requests_superseded_check', onDelete: null, references: '-' },
    ]);

    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname IN ('regularization_requests_one_in_force_key', 'regularization_requests_supersededByRequestId_key')
      ORDER BY c.relname`;
    expect(indexes).toEqual([
      {
        name: 'regularization_requests_one_in_force_key',
        definition: `CREATE UNIQUE INDEX regularization_requests_one_in_force_key ON public.regularization_requests USING btree ("userId", "workDate") WHERE ((status = 'APPROVED'::"ApprovalStatus") AND ("supersededByRequestId" IS NULL))`,
      },
      {
        name: 'regularization_requests_supersededByRequestId_key',
        definition: 'CREATE UNIQUE INDEX "regularization_requests_supersededByRequestId_key" ON public.regularization_requests USING btree ("supersededByRequestId")',
      },
    ]);

    // The backfill lifts FORCE and restores it.
    const [table] = await owner.$queryRaw<{ enabled: boolean; forced: boolean; policies: number }[]>`
      SELECT c.relrowsecurity AS "enabled", c.relforcerowsecurity AS "forced",
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS "policies"
      FROM pg_class c WHERE c.oid = '"regularization_requests"'::regclass`;
    expect(table).toEqual({ enabled: true, forced: true, policies: 1 });
  });

  it('rejects an invalid supersession and a second approval in force; app_user sets it in its own tenant only', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const workDate = new Date('2030-06-03');
    const request = (data: Record<string, unknown>) =>
      inTenant((tx) =>
        tx.regularizationRequest.create({
          data: {
            tenantId,
            userId: user.id,
            workDate,
            correctionType: 'WRONG_TIMES',
            proposedIn: new Date('2030-06-03T03:30:00Z'),
            proposedOut: new Date('2030-06-03T12:30:00Z'),
            reason: 'Fictional reason for the test',
            ...data,
          },
        }),
      );
    const approved = { status: 'APPROVED', reviewedAt: new Date('2030-06-04T05:00:00Z') };
    const first = await request(approved);
    await expect(request(approved)).rejects.toThrow(/regularization_requests_one_in_force_key|Unique constraint/);
    const pending = await request({});
    const update = (id: string, data: Record<string, unknown>) => inTenant((tx) => tx.regularizationRequest.update({ where: { id }, data }));
    await expect(update(first.id, { supersededByRequestId: first.id })).rejects.toThrow(/regularization_requests_superseded_check/);
    await expect(update(pending.id, { supersededByRequestId: first.id })).rejects.toThrow(/regularization_requests_superseded_check/);
    await expect(update(first.id, { supersededByRequestId: randomUUID() })).rejects.toThrow(/regularization_requests_supersededByRequestId_fkey|Foreign key constraint/);

    // The approval order: supersede the one in force, then approve its replacement.
    await update(first.id, { supersededByRequestId: pending.id });
    await update(pending.id, approved);
    const third = await request({ workDate: new Date('2030-06-05'), ...approved });
    // A request replaces at most one other.
    await expect(update(third.id, { supersededByRequestId: pending.id })).rejects.toThrow(/regularization_requests_supersededByRequestId_key|Unique constraint/);
    // A superseded request stays APPROVED, and the request that replaced it cannot be deleted.
    await expect(update(first.id, { status: 'CANCELLED', reviewedAt: null })).rejects.toThrow(/regularization_requests_superseded_check/);
    await expect(inTenant((tx) => tx.regularizationRequest.delete({ where: { id: pending.id } }))).rejects.toThrow(/regularization_requests_supersededByRequestId_fkey|Foreign key constraint/);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, tenantId, (tx) => tx.regularizationRequest.update({ where: { id: third.id }, data: { supersededByRequestId: first.id } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.regularizationRequest.delete({ where: { id: third.id } }))).rejects.toThrow(/permission denied/);
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.regularizationRequest.findMany({ where: { id: first.id } }))).toEqual([]);
      const { count } = await runInTenant(app, other.tenant.id, (tx) => tx.regularizationRequest.updateMany({ where: { id: pending.id }, data: { supersededByRequestId: null } }));
      expect(count).toBe(0);
      expect(await app.regularizationRequest.count({ where: { id: first.id } })).toBe(0);
    } finally {
      await app.$disconnect();
    }
  });

  it('adds task versions, start times, deactivated statuses, board keys, and the one-level subtask trigger, with forced RLS (migration tasks_core)', async () => {
    const columns = await owner.$queryRaw<{ column: string; type: string; nullable: string; default: string | null }[]>`
      SELECT table_name || '.' || column_name AS "column", udt_name AS "type", is_nullable AS "nullable", column_default AS "default"
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND ((table_name = 'tasks' AND column_name IN ('startAt', 'version', 'sortOrder')) OR (table_name = 'task_statuses' AND column_name = 'deletedAt'))
      ORDER BY 1`;
    expect(columns).toEqual([
      { column: 'task_statuses.deletedAt', type: 'timestamptz', nullable: 'YES', default: null },
      { column: 'tasks.sortOrder', type: 'float8', nullable: 'NO', default: '0' },
      { column: 'tasks.startAt', type: 'timestamptz', nullable: 'YES', default: null },
      { column: 'tasks.version', type: 'int4', nullable: 'NO', default: '1' },
    ]);

    const checks = await owner.$queryRaw<{ name: string }[]>`
      SELECT conname AS "name" FROM pg_constraint
      WHERE conrelid IN ('tasks'::regclass, 'task_statuses'::regclass) AND contype = 'c'
      ORDER BY conname`;
    expect(checks.map((c) => c.name)).toEqual([
      'task_statuses_name_check',
      'task_statuses_sort_order_check',
      'tasks_dates_check',
      'tasks_description_check',
      'tasks_parent_not_self_check',
      'tasks_recurrence_master_fields_check',
      'tasks_recurrence_source_not_self_check',
      'tasks_title_check',
      'tasks_version_check',
    ]);

    const indexes = await owner.$queryRaw<{ name: string; definition: string }[]>`
      SELECT c.relname AS "name", pg_get_indexdef(i.indexrelid) AS "definition"
      FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE i.indrelid IN ('tasks'::regclass, 'task_statuses'::regclass) AND (c.relname LIKE '%unique%' OR c.relname LIKE '%name_key' OR c.relname LIKE '%creatorId%')
      ORDER BY c.relname`;
    expect(indexes).toEqual([
      {
        name: 'task_statuses_unique_name',
        definition: 'CREATE UNIQUE INDEX task_statuses_unique_name ON public.task_statuses USING btree ("tenantId", name) WHERE ("deletedAt" IS NULL)',
      },
      {
        name: 'tasks_tenantId_creatorId_createdAt_idx',
        definition: 'CREATE INDEX "tasks_tenantId_creatorId_createdAt_idx" ON public.tasks USING btree ("tenantId", "creatorId", "createdAt")',
      },
      {
        name: 'tasks_unique_recurrence_occurrence',
        definition: 'CREATE UNIQUE INDEX tasks_unique_recurrence_occurrence ON public.tasks USING btree ("recurrenceSourceId", "recurrenceDate")',
      },
      {
        name: 'tasks_unique_sort_key',
        definition: 'CREATE UNIQUE INDEX tasks_unique_sort_key ON public.tasks USING btree ("statusId", "sortOrder") WHERE ("deletedAt" IS NULL)',
      },
    ]);

    const [trigger] = await owner.$queryRaw<{ name: string; timing: string; fn: string; publicCanRun: boolean; securityDefiner: boolean; config: string[] | null }[]>`
      SELECT tg.tgname AS "name", CASE WHEN tg.tgtype & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END AS "timing", p.proname AS "fn",
             EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                     WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') AS "publicCanRun",
             p.prosecdef AS "securityDefiner", p.proconfig AS "config"
      FROM pg_trigger tg JOIN pg_proc p ON p.oid = tg.tgfoid
      WHERE tg.tgrelid = 'tasks'::regclass AND NOT tg.tgisinternal`;
    expect(trigger).toEqual({
      name: 'tasks_one_level_subtasks',
      timing: 'BEFORE',
      fn: 'tasks_one_level_subtasks',
      publicCanRun: false,
      securityDefiner: false,
      config: ['search_path=pg_catalog, public'],
    });

    const enums = await owner.$queryRaw<{ labels: string[] }[]>`
      SELECT array_agg(e.enumlabel ORDER BY e.enumsortorder)::text[] AS "labels"
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typname = 'TaskActivityType'`;
    expect(enums).toEqual([
      { labels: ['CREATED', 'UPDATED', 'STATUS_CHANGED', 'ASSIGNED', 'COMMENTED', 'ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED', 'ARCHIVED', 'RESTORED', 'MOVED', 'WATCHER_CHANGED'] },
    ]);

    const tables = await owner.$queryRaw<{ table: string; enabled: boolean; forced: boolean; policies: number; privileges: string[] }[]>`
      SELECT c.relname AS "table", c.relrowsecurity AS "enabled", c.relforcerowsecurity AS "forced",
             (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'tenant_isolation') AS "policies",
             ARRAY(SELECT g.privilege_type::text FROM information_schema.role_table_grants g
                   WHERE g.table_schema = 'public' AND g.table_name = c.relname AND g.grantee = 'app_user'
                   ORDER BY g.privilege_type) AS "privileges"
      FROM pg_class c WHERE c.relname IN ('tasks', 'task_statuses', 'task_activities', 'task_watchers') AND c.relkind = 'r'
      ORDER BY c.relname`;
    expect(tables).toEqual([
      { table: 'task_activities', enabled: true, forced: true, policies: 1, privileges: ['INSERT', 'SELECT'] },
      { table: 'task_statuses', enabled: true, forced: true, policies: 1, privileges: ['INSERT', 'SELECT', 'UPDATE'] },
      { table: 'task_watchers', enabled: true, forced: true, policies: 1, privileges: ['DELETE', 'INSERT', 'SELECT', 'UPDATE'] },
      { table: 'tasks', enabled: true, forced: true, policies: 1, privileges: ['INSERT', 'SELECT', 'UPDATE'] },
    ]);
  });

  it('rejects invalid tasks, two-level subtasks, and duplicate live keys and names; app_user cannot delete tasks or change activity, and works its own tenant only', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const statuses = await inTenant((tx) => tx.taskStatus.findMany({ orderBy: { sortOrder: 'asc' } }));
    expect(statuses.map((s) => [s.name, s.category, s.sortOrder])).toEqual([
      ['To do', 'TODO', 0],
      ['In progress', 'IN_PROGRESS', 1],
      ['In review', 'REVIEW', 2],
      ['Done', 'DONE', 3],
    ]);
    const statusId = statuses[0].id;
    let key = 0;
    const task = (data: Record<string, unknown> = {}) =>
      inTenant((tx) => tx.task.create({ data: { tenantId, title: 'Fictional task', statusId, priority: 'MEDIUM', creatorId: user.id, sortOrder: (key += 1), ...data } }));

    await expect(task({ title: '   ' })).rejects.toThrow(/tasks_title_check/);
    await expect(task({ title: 'a'.repeat(201) })).rejects.toThrow(/tasks_title_check/);
    await expect(task({ description: 'a'.repeat(5001) })).rejects.toThrow(/tasks_description_check/);
    await expect(task({ startAt: new Date('2030-01-02T00:00:00Z'), dueAt: new Date('2030-01-01T00:00:00Z') })).rejects.toThrow(/tasks_dates_check/);
    await expect(task({ version: 0 })).rejects.toThrow(/tasks_version_check/);
    const selfId = randomUUID();
    await expect(task({ id: selfId, parentId: selfId })).rejects.toThrow(/tasks_parent_not_self_check|tasks_parentId_fkey|Foreign key constraint/);

    const parent = await task();
    const child = await task({ parentId: parent.id });
    await expect(task({ parentId: child.id })).rejects.toThrow(/tasks_one_level_subtasks/);
    const loner = await task();
    await expect(inTenant((tx) => tx.task.update({ where: { id: parent.id }, data: { parentId: loner.id } }))).rejects.toThrow(/tasks_one_level_subtasks/);

    // Board keys are unique among live tasks of a status only.
    await expect(task({ sortOrder: parent.sortOrder })).rejects.toThrow(/tasks_unique_sort_key|Unique constraint/);
    await inTenant((tx) => tx.task.update({ where: { id: loner.id }, data: { deletedAt: new Date() } }));
    await task({ sortOrder: loner.sortOrder });

    // Status names are unique among live statuses only.
    const status = (name: string, data: Record<string, unknown> = {}) => inTenant((tx) => tx.taskStatus.create({ data: { tenantId, name, category: 'TODO', ...data } }));
    await expect(status('To do')).rejects.toThrow(/task_statuses_unique_name|Unique constraint/);
    await expect(status('  ')).rejects.toThrow(/task_statuses_name_check/);
    await expect(status('a'.repeat(51))).rejects.toThrow(/task_statuses_name_check/);
    await expect(status('Negative', { sortOrder: -1 })).rejects.toThrow(/task_statuses_sort_order_check/);
    const old = await status('Blocked', { deletedAt: new Date() });
    await status('Blocked');

    const app = appClient({ poolSize: 1 });
    try {
      const activity = await runInTenant(app, tenantId, (tx) => tx.taskActivity.create({ data: { tenantId, taskId: parent.id, actorId: user.id, type: 'CREATED', data: { changes: [] } } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.taskActivity.update({ where: { id: activity.id }, data: { type: 'UPDATED' } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.taskActivity.delete({ where: { id: activity.id } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.task.delete({ where: { id: loner.id } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.taskStatus.delete({ where: { id: old.id } }))).rejects.toThrow(/permission denied/);
      await runInTenant(app, tenantId, (tx) => tx.task.update({ where: { id: parent.id }, data: { version: { increment: 1 } } }));
      const watcher = await runInTenant(app, tenantId, (tx) => tx.taskWatcher.create({ data: { tenantId, taskId: parent.id, userId: user.id } }));
      await runInTenant(app, tenantId, (tx) => tx.taskWatcher.delete({ where: { id: watcher.id } }));

      expect(await runInTenant(app, other.tenant.id, (tx) => tx.task.findMany({ where: { id: parent.id } }))).toEqual([]);
      expect((await runInTenant(app, other.tenant.id, (tx) => tx.task.updateMany({ where: { id: parent.id }, data: { title: 'Taken over' } }))).count).toBe(0);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.task.create({ data: { tenantId, title: 'Planted', statusId, priority: 'LOW', creatorId: user.id, sortOrder: 9999 } })),
      ).rejects.toThrow(/row-level security/);
      expect(await app.task.count({ where: { id: parent.id } })).toBe(0);
      expect(await app.taskStatus.count()).toBe(0);
    } finally {
      await app.$disconnect();
    }
  });

  it('constrains the leave tables and keeps them undeletable for the app role (migration 20261207120000_leave)', async () => {
    const { tenant, user } = await seedTenantWithPunch(owner);
    const other = await seedTenantWithPunch(owner);
    const tenantId = tenant.id;
    const inTenant = <T>(fn: (tx: TenantTransaction) => Promise<T>) => runInTenant(owner, tenantId, fn);
    const leaveType = await inTenant((tx) => tx.leaveType.create({ data: { tenantId, name: 'Sick leave', code: 'SICK', accrual: 'YEARLY', accrualDays: 12, createdAt: new Date() } }));
    const balance = await inTenant((tx) => tx.leaveBalance.create({ data: { tenantId, userId: user.id, leaveTypeId: leaveType.id, year: 2030, balanceDays: 10, usedDays: 4, creditedDays: 8, manualDays: 2 } }));
    const now = new Date();
    const request = (data: Record<string, unknown>) =>
      inTenant((tx) =>
        tx.leaveRequest.create({
          data: {
            tenantId,
            userId: user.id,
            leaveTypeId: leaveType.id,
            startDate: new Date('2030-05-06'),
            endDate: new Date('2030-05-09'),
            days: 4,
            status: 'PENDING',
            createdAt: now,
            ...data,
          },
        }),
      );

    // The range, the day count, and the free-text limit.
    await expect(request({ endDate: new Date('2030-05-05') })).rejects.toThrow(/leave_requests_range_check/);
    await expect(request({ days: 0 })).rejects.toThrow(/leave_requests_days_check/);
    await expect(request({ days: -1 })).rejects.toThrow(/leave_requests_days_check/);
    await expect(request({ reason: 'x'.repeat(501) })).rejects.toThrow(/leave_requests_reason_check/);

    // The decision state: pending carries no decision, decided carries one.
    await expect(request({ status: 'APPROVED' })).rejects.toThrow(/leave_requests_decision_check/);
    await expect(request({ status: 'PENDING', decidedAt: now })).rejects.toThrow(/leave_requests_decision_check/);
    await expect(request({ status: 'PENDING', decisionNote: 'no' })).rejects.toThrow(/leave_requests_decision_check/);

    // Nobody approves or rejects their own request; a cancel keeps the requester's own id.
    await expect(request({ status: 'APPROVED', decidedAt: now, decidedById: user.id })).rejects.toThrow(/leave_requests_not_self_reviewed_check/);
    await expect(request({ status: 'REJECTED', decidedAt: now, decidedById: user.id })).rejects.toThrow(/leave_requests_not_self_reviewed_check/);
    await request({ status: 'CANCELLED', decidedAt: now, decidedById: user.id });
    await expect(request({ status: 'CANCELLED' })).rejects.toThrow(/leave_requests_decision_check/);
    const reviewerId = (await inTenant((tx) => tx.user.create({ data: { tenantId, email: `leave-reviewer-${randomUUID().slice(0, 8)}@example.test`, name: 'Test leave reviewer' } }))).id;
    await request({ status: 'APPROVED', decidedAt: now, decidedById: reviewerId });
    const pending = await request({});
    await expect(inTenant((tx) => tx.leaveRequest.update({ where: { id: pending.id }, data: { status: 'APPROVED' } }))).rejects.toThrow(/leave_requests_decision_check/);
    await expect(inTenant((tx) => tx.leaveRequest.update({ where: { id: pending.id }, data: { status: 'REJECTED', decidedAt: now, decidedById: user.id } }))).rejects.toThrow(/leave_requests_not_self_reviewed_check/);
    await inTenant((tx) => tx.leaveRequest.update({ where: { id: pending.id }, data: { status: 'APPROVED', decidedById: reviewerId, decidedAt: now } }));

    // The credit is credited days plus the manual part, and neither is ever negative.
    await expect(inTenant((tx) => tx.leaveBalance.update({ where: { id: balance.id }, data: { creditedDays: 3, manualDays: 2 } }))).rejects.toThrow(/leave_balances_parts_sum_check/);
    await expect(inTenant((tx) => tx.leaveBalance.update({ where: { id: balance.id }, data: { balanceDays: -1 } }))).rejects.toThrow(/leave_balances_non_negative_check/);
    await expect(inTenant((tx) => tx.leaveBalance.update({ where: { id: balance.id }, data: { usedDays: -0.5 } }))).rejects.toThrow(/leave_balances_non_negative_check/);
    await expect(inTenant((tx) => tx.leaveBalance.update({ where: { id: balance.id }, data: { creditedDays: -1, balanceDays: -1 } }))).rejects.toThrow(/leave_balances_parts_sum_check|leave_balances_non_negative_check/);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, tenantId, (tx) => tx.leaveRequest.update({ where: { id: pending.id }, data: { days: 4.5 } }));
      await expect(runInTenant(app, tenantId, (tx) => tx.leaveRequest.delete({ where: { id: pending.id } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.leaveBalance.delete({ where: { id: balance.id } }))).rejects.toThrow(/permission denied/);
      await expect(runInTenant(app, tenantId, (tx) => tx.leaveType.delete({ where: { id: leaveType.id } }))).rejects.toThrow(/permission denied/);
      expect(await runInTenant(app, other.tenant.id, (tx) => tx.leaveRequest.findMany({ where: { id: pending.id } }))).toEqual([]);
      await expect(
        runInTenant(app, other.tenant.id, (tx) => tx.leaveRequest.create({ data: { tenantId, userId: user.id, leaveTypeId: leaveType.id, startDate: new Date('2030-05-06'), endDate: new Date('2030-05-06'), days: 1, createdAt: now } })),
      ).rejects.toThrow(/row-level security/);
      expect(await app.leaveRequest.count({ where: { id: pending.id } })).toBe(0);
      expect(await app.leaveType.count()).toBe(0);
    } finally {
      await app.$disconnect();
    }
  });
});
