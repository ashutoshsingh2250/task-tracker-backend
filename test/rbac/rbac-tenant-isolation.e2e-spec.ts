import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { assignRole, createCustomRole, seedSignedInUser, systemRoleId } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

/** Tenant B's roles, permissions, and assignments, as seen from tenant A. */
describe('RBAC tenant isolation', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Awaited<ReturnType<typeof seedTenant>>;
  let b: Awaited<ReturnType<typeof seedTenant>>;
  let adminA: Awaited<ReturnType<typeof seedSignedInUser>>;
  const bIds = {} as { user: string; customRole: string; systemRole: string; assignment: string };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedTenant(owner);
    b = await seedTenant(owner);
    adminA = await seedSignedInUser(owner, t.server, a, 'TENANT_ADMIN');
    bIds.user = (await seedUser(owner, b.id)).id;
    bIds.customRole = await createCustomRole(owner, b.id, ['users:read']);
    bIds.systemRole = await systemRoleId(owner, b.id, 'EMPLOYEE');
    bIds.assignment = await assignRole(owner, b.id, bIds.user, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it("does not show tenant B's roles, permissions, or assignments to tenant A", async () => {
    const [roles, permissions, assignments] = await prisma.withTenant(a.id, async (tx) => [
      await tx.role.findMany({ where: { id: { in: [bIds.customRole, bIds.systemRole] } } }),
      await tx.rolePermission.findMany({ where: { roleId: bIds.customRole } }),
      await tx.roleAssignment.findMany({ where: { id: bIds.assignment } }),
    ] as const);
    expect([roles, permissions, assignments]).toEqual([[], [], []]);
  });

  it("does not let tenant A write rows into tenant B or change B's rows", async () => {
    await expect(
      prisma.withTenant(a.id, (tx) => tx.role.create({ data: { tenantId: b.id, name: 'Planted' } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) => tx.rolePermission.create({ data: { tenantId: b.id, roleId: bIds.customRole, permission: 'billing:manage' } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) =>
        tx.roleAssignment.create({ data: { tenantId: b.id, userId: bIds.user, roleId: bIds.systemRole, scope: 'SELF' } }),
      ),
    ).rejects.toThrow(/row-level security policy/);

    const [updated, deleted] = await prisma.withTenant(a.id, async (tx) => [
      await tx.role.updateMany({ where: { id: bIds.customRole }, data: { name: 'Renamed' } }),
      await tx.roleAssignment.deleteMany({ where: { id: bIds.assignment } }),
    ] as const);
    expect([updated.count, deleted.count]).toEqual([0, 0]);
  });

  it("answers tenant A's admin requests for tenant B's ids with 404 and changes nothing", async () => {
    const cookie = adminA.cookie;
    const listed = await apiGet(t.server, '/admin/roles').set('Cookie', cookie).expect(200);
    expect(bodyOf<{ id: string }[]>(listed).map((r) => r.id)).not.toContain(bIds.customRole);

    await apiPatch(t.server, `/admin/roles/${bIds.customRole}`).set('Cookie', cookie).send({ name: 'Taken over' }).expect(404);
    await apiGet(t.server, `/admin/users/${bIds.user}/role-assignments`).set('Cookie', cookie).expect(404);
    const roleA = await systemRoleId(owner, a.id, 'EMPLOYEE');
    await apiPost(t.server, '/admin/role-assignments').set('Cookie', cookie).send({ userId: bIds.user, roleId: roleA, scope: 'SELF' }).expect(404);
    await apiPost(t.server, '/admin/role-assignments')
      .set('Cookie', cookie)
      .send({ userId: adminA.user.id, roleId: bIds.customRole, scope: 'SELF' })
      .expect(404);
    await apiDelete(t.server, `/admin/role-assignments/${bIds.assignment}`).set('Cookie', cookie).expect(404);
    await apiPost(t.server, `/admin/users/${bIds.user}/unlock`).set('Cookie', cookie).expect(404);
    await apiPost(t.server, `/admin/users/${bIds.user}/mfa-reset`).set('Cookie', cookie).expect(404);

    const intact = await prisma.withTenant(b.id, async (tx) => [
      await tx.role.findUniqueOrThrow({ where: { id: bIds.customRole } }),
      await tx.roleAssignment.count({ where: { id: bIds.assignment } }),
    ] as const);
    expect(intact[0].name).not.toBe('Taken over');
    expect(intact[1]).toBe(1);
  });

  it("does not count tenant B's grants for a tenant A session", async () => {
    const me = await apiGet(t.server, '/auth/me').set('Cookie', adminA.cookie).expect(200);
    expect(bodyOf<{ grants: { roleId: string }[] }>(me).grants.map((g) => g.roleId)).toEqual([await systemRoleId(owner, a.id, 'TENANT_ADMIN')]);
  });
});
