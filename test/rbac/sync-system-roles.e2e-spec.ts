import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { listTenants, SyncTargetNotFoundError, syncSystemRoles } from '../../src/rbac/sync-system-roles.js';
import { ownerClient } from '../database/helpers.js';
import { seedUser } from '../support/auth-fixtures.js';

/** A tenant as it was before deliverable 5: no roles at all. */
async function seedLegacyTenant(owner: PrismaClient) {
  const id = randomUUID();
  const slug = `legacy-${id.slice(0, 8)}`;
  await runInTenant(owner, id, (tx) => tx.tenant.create({ data: { id, name: 'Legacy tenant', slug, timezone: 'UTC', settings: {} } }));
  return { id, slug };
}

describe('roles:sync backfill (owner role)', () => {
  let owner: PrismaClient;

  beforeAll(() => {
    owner = ownerClient();
  });

  afterAll(async () => {
    await owner.$disconnect();
  });

  it('seeds the system roles in an existing tenant and is idempotent', async () => {
    const legacy = await seedLegacyTenant(owner);
    const [first] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(first).toMatchObject({ slug: legacy.slug, updated: [], tenantAdmins: 0, adminAssigned: false });
    expect(first.created).toHaveLength(5);

    const [second] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(second).toMatchObject({ created: [], updated: [] });
    const roles = await runInTenant(owner, legacy.id, (tx) => tx.role.count({ where: { isSystem: true } }));
    expect(roles).toBe(5);
  });

  it('backfills the default task statuses in a tenant that has none, once, and leaves a tenant with its own statuses alone', async () => {
    const legacy = await seedLegacyTenant(owner);
    const [first] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(first.taskStatusesSeeded).toBe(4);
    const statuses = await runInTenant(owner, legacy.id, (tx) => tx.taskStatus.findMany({ orderBy: { sortOrder: 'asc' }, select: { name: true, category: true, sortOrder: true } }));
    expect(statuses).toEqual([
      { name: 'To do', category: 'TODO', sortOrder: 0 },
      { name: 'In progress', category: 'IN_PROGRESS', sortOrder: 1 },
      { name: 'In review', category: 'REVIEW', sortOrder: 2 },
      { name: 'Done', category: 'DONE', sortOrder: 3 },
    ]);
    const [second] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(second.taskStatusesSeeded).toBe(0);
    const audit = await runInTenant(owner, legacy.id, (tx) => tx.auditLog.findMany({ where: { action: 'task_status.seeded' }, select: { actorType: true, after: true } }));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', after: { source: 'roles:sync' } });

    // A tenant that renamed or deactivated its statuses keeps them: the backfill only fills an empty board.
    const custom = await seedLegacyTenant(owner);
    await runInTenant(owner, custom.id, (tx) => tx.taskStatus.create({ data: { tenantId: custom.id, name: 'Backlog', category: 'TODO', deletedAt: new Date() } }));
    const [report] = await syncSystemRoles(owner, { tenantSlug: custom.slug });
    expect(report.taskStatusesSeeded).toBe(0);
    expect(await runInTenant(owner, custom.id, (tx) => tx.taskStatus.count())).toBe(1);
  });

  it('restores a system role whose permissions drifted, with an audit entry', async () => {
    const legacy = await seedLegacyTenant(owner);
    await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    await runInTenant(owner, legacy.id, async (tx) => {
      const employee = await tx.role.findFirstOrThrow({ where: { systemKey: 'EMPLOYEE' } });
      await tx.rolePermission.create({ data: { tenantId: legacy.id, roleId: employee.id, permission: 'billing:manage' } });
    });

    const [report] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(report.updated).toEqual(['EMPLOYEE']);
    const audit = await runInTenant(owner, legacy.id, (tx) => tx.auditLog.findMany({ where: { action: 'role.updated' } }));
    expect(audit).toHaveLength(1);
    const { before, after } = audit[0] as unknown as { before: { permissions: string[] }; after: { permissions: string[] } };
    expect(before.permissions).toContain('billing:manage');
    expect(after.permissions).not.toContain('billing:manage');
  });

  it('adds keys that were added to a system role definition, keeping the role and its assignments', async () => {
    const legacy = await seedLegacyTenant(owner);
    await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    const user = await seedUser(owner, legacy.id);
    // A tenant seeded before deliverable 6: no system role has org:read or org:write.
    const hrAdminId = await runInTenant(owner, legacy.id, async (tx) => {
      await tx.rolePermission.deleteMany({ where: { permission: { in: ['org:read', 'org:write'] } } });
      const hrAdmin = await tx.role.findFirstOrThrow({ where: { systemKey: 'HR_ADMIN' } });
      await tx.roleAssignment.create({ data: { tenantId: legacy.id, userId: user.id, roleId: hrAdmin.id, scope: 'TENANT' } });
      return hrAdmin.id;
    });

    const [report] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(report.updated.sort()).toEqual(['HR_ADMIN', 'MANAGER', 'SITE_ADMIN', 'TENANT_ADMIN']);
    const holders = await runInTenant(owner, legacy.id, (tx) =>
      tx.rolePermission.findMany({
        where: { permission: { in: ['org:read', 'org:write'] } },
        select: { permission: true, role: { select: { systemKey: true } } },
      }),
    );
    const keysWith = (permission: string) =>
      holders.filter((h) => h.permission === permission).map((h) => h.role.systemKey).sort();
    expect(keysWith('org:read')).toEqual(['HR_ADMIN', 'MANAGER', 'SITE_ADMIN', 'TENANT_ADMIN']);
    expect(keysWith('org:write')).toEqual(['HR_ADMIN', 'TENANT_ADMIN']);

    const assignment = await runInTenant(owner, legacy.id, (tx) =>
      tx.roleAssignment.findFirst({ where: { userId: user.id, roleId: hrAdminId, scope: 'TENANT' } }),
    );
    expect(assignment).not.toBeNull();
    const audit = await runInTenant(owner, legacy.id, (tx) =>
      tx.auditLog.findFirstOrThrow({ where: { action: 'role.updated', entityId: hrAdminId } }),
    );
    const { before, after } = audit as unknown as { before: { permissions: string[] }; after: { permissions: string[] } };
    expect(before.permissions).not.toContain('org:write');
    expect(after.permissions).toEqual(expect.arrayContaining(['org:read', 'org:write']));
  });

  it('makes an existing user the Tenant Admin when asked', async () => {
    const legacy = await seedLegacyTenant(owner);
    const user = await seedUser(owner, legacy.id);
    const [report] = await syncSystemRoles(owner, { tenantSlug: legacy.slug, adminEmail: user.email.toUpperCase() });
    expect(report).toMatchObject({ adminAssigned: true, tenantAdmins: 1 });
    const [again] = await syncSystemRoles(owner, { tenantSlug: legacy.slug, adminEmail: user.email });
    expect(again).toMatchObject({ adminAssigned: false, tenantAdmins: 1 });

    await expect(syncSystemRoles(owner, { tenantSlug: legacy.slug, adminEmail: 'nobody@example.test' })).rejects.toBeInstanceOf(
      SyncTargetNotFoundError,
    );
    await expect(syncSystemRoles(owner, { tenantSlug: 'no-such-tenant' })).rejects.toBeInstanceOf(SyncTargetNotFoundError);
  });

  // Without a slug the sync visits every tenant in the shared test database, including tenants other test files
  // are using, so this checks the listing it iterates instead of running it.
  it('lists every tenant through the directory policy when no slug is given', async () => {
    const [first, second] = [await seedLegacyTenant(owner), await seedLegacyTenant(owner)];
    const slugs = (await listTenants(owner)).map((t) => t.slug);
    expect(slugs).toEqual(expect.arrayContaining([first.slug, second.slug]));
    expect((await listTenants(owner, first.slug)).map((t) => t.slug)).toEqual([first.slug]);
    await expect(owner.tenant.findMany({ where: { slug: first.slug } })).resolves.toEqual([]);
  });

  it('gives active and invited users without it the Employee role at self scope, once', async () => {
    const legacy = await seedLegacyTenant(owner);
    const active = await seedUser(owner, legacy.id);
    const invited = await seedUser(owner, legacy.id, { status: 'INVITED' });
    const deactivated = await seedUser(owner, legacy.id, { status: 'DEACTIVATED' });
    const [first] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(first.employeeRolesAdded).toBe(2);

    const already = await seedUser(owner, legacy.id);
    await runInTenant(owner, legacy.id, async (tx) => {
      const employee = await tx.role.findFirstOrThrow({ where: { systemKey: 'EMPLOYEE' } });
      const manager = await tx.role.findFirstOrThrow({ where: { systemKey: 'MANAGER' } });
      await tx.roleAssignment.create({ data: { tenantId: legacy.id, userId: already.id, roleId: employee.id, scope: 'SELF' } });
      await tx.roleAssignment.create({ data: { tenantId: legacy.id, userId: already.id, roleId: manager.id, scope: 'REPORTS' } });
    });
    const newcomer = await seedUser(owner, legacy.id);

    const [second] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(second.employeeRolesAdded).toBe(1);
    const [third] = await syncSystemRoles(owner, { tenantSlug: legacy.slug });
    expect(third.employeeRolesAdded).toBe(0);

    const employeeAssignments = await runInTenant(owner, legacy.id, (tx) =>
      tx.roleAssignment.findMany({
        where: { role: { systemKey: 'EMPLOYEE' } },
        select: { userId: true, scope: true, scopeId: true },
      }),
    );
    const byUser = (id: string) => employeeAssignments.filter((a) => a.userId === id);
    for (const user of [active, invited, already, newcomer]) {
      expect(byUser(user.id)).toEqual([{ userId: user.id, scope: 'SELF', scopeId: null }]);
    }
    expect(byUser(deactivated.id)).toEqual([]);

    const audit = await runInTenant(owner, legacy.id, (tx) =>
      tx.auditLog.findMany({ where: { action: 'role_assignment.created' }, select: { actorType: true, after: true } }),
    );
    expect(audit).toHaveLength(3);
    expect(audit.every((a) => a.actorType === 'SYSTEM')).toBe(true);
    expect(audit[0].after).toMatchObject({ systemKey: 'EMPLOYEE', scope: 'SELF', source: 'roles:sync' });
  });
});
