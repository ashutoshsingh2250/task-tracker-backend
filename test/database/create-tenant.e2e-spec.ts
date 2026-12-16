import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { SYSTEM_ROLES } from '../../src/rbac/system-roles.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';

describe('createTenant (owner role)', () => {
  let owner: PrismaClient;

  beforeAll(() => {
    owner = ownerClient();
  });

  afterAll(async () => {
    await owner.$disconnect();
  });

  it('creates the tenant, its system roles, its default task statuses, and their audit entries in one transaction', async () => {
    const slug = `create-${randomUUID().slice(0, 8)}`;
    const tenant = await createTenant(owner, { name: ' Fictional Works ', slug, timezone: 'Asia/Kolkata' });

    expect(tenant).toMatchObject({ name: 'Fictional Works', slug, timezone: 'Asia/Kolkata', status: 'ACTIVE', adminUserId: null });
    const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ orderBy: { id: 'asc' } }));
    expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', action: 'tenant.created', entityType: 'Tenant', entityId: tenant.id });
    expect(audit.slice(1).map((row) => [row.actorType, row.action])).toEqual([...SYSTEM_ROLES.map(() => ['SYSTEM', 'role.created']), ['SYSTEM', 'task_status.seeded']]);

    const statuses = await runInTenant(owner, tenant.id, (tx) => tx.taskStatus.findMany({ orderBy: { sortOrder: 'asc' }, select: { id: true, name: true, category: true, sortOrder: true, deletedAt: true } }));
    expect(statuses.map((s) => [s.name, s.category, s.sortOrder, s.deletedAt])).toEqual([
      ['To do', 'TODO', 0, null],
      ['In progress', 'IN_PROGRESS', 1, null],
      ['In review', 'REVIEW', 2, null],
      ['Done', 'DONE', 3, null],
    ]);
    expect(audit.at(-1)).toMatchObject({ entityType: 'TaskStatus', after: { source: 'tenant:create', statuses: statuses.map((s) => ({ id: s.id, category: s.category, position: s.sortOrder })) } });

    const roles = await runInTenant(owner, tenant.id, (tx) =>
      tx.role.findMany({ select: { name: true, isSystem: true, systemKey: true, permissions: { select: { permission: true } } } }),
    );
    expect(roles).toHaveLength(5);
    for (const definition of SYSTEM_ROLES) {
      const role = roles.find((r) => r.systemKey === definition.key);
      expect(role).toMatchObject({ name: definition.name, isSystem: true });
      expect(role!.permissions.map((p) => p.permission).sort()).toEqual([...definition.permissions].sort());
    }
  });

  it('makes the first user an INVITED Tenant Admin at tenant scope, with the default Employee role', async () => {
    const slug = `admin-${randomUUID().slice(0, 8)}`;
    const startedAt = new Date();
    const tenant = await createTenant(owner, {
      name: 'Fictional Admins',
      slug,
      timezone: 'UTC',
      admin: { email: ' First.Admin@Example.Test ', name: 'First Admin' },
    });

    const user = await runInTenant(owner, tenant.id, (tx) =>
      tx.user.findUniqueOrThrow({
        where: { id: tenant.adminUserId! },
        select: {
          email: true,
          status: true,
          invitationExpiresAt: true,
          roleAssignments: { select: { scope: true, scopeId: true, role: { select: { systemKey: true } } }, orderBy: { scope: 'asc' } },
        },
      }),
    );
    expect(user).toMatchObject({
      email: 'first.admin@example.test',
      status: 'INVITED',
      roleAssignments: [
        { scope: 'TENANT', scopeId: null, role: { systemKey: 'TENANT_ADMIN' } },
        { scope: 'SELF', scopeId: null, role: { systemKey: 'EMPLOYEE' } },
      ],
    });
    expect(user.invitationExpiresAt?.getTime()).toBeGreaterThan(startedAt.getTime());
    expect(user.invitationExpiresAt?.getTime()).toBeLessThanOrEqual(startedAt.getTime() + 8 * 24 * 60 * 60 * 1000);
    const actions = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ select: { action: true } }));
    expect(actions.map((a) => a.action)).toEqual(expect.arrayContaining(['user.created', 'role_assignment.created']));
  });

  it('rejects a duplicate slug and keeps the first tenant', async () => {
    const slug = `dup-${randomUUID().slice(0, 8)}`;
    const first = await createTenant(owner, { name: 'First', slug, timezone: 'UTC' });

    await expect(createTenant(owner, { name: 'Second', slug, timezone: 'UTC' })).rejects.toMatchObject({ code: 'P2002' });
    const kept = await runInTenant(owner, first.id, (tx) => tx.tenant.findUnique({ where: { slug } }));
    expect(kept?.name).toBe('First');
  });
});
