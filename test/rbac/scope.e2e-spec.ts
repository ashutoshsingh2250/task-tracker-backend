import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import type { Access } from '../../src/rbac/access.js';
import { AccessService } from '../../src/rbac/access.service.js';
import type { Permission } from '../../src/rbac/permissions.js';
import { OutOfScopeError, PermissionDeniedError } from '../../src/rbac/rbac.errors.js';
import { ScopeService } from '../../src/rbac/scope.service.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { assignRole, placeUser, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

describe('Scope resolution', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let prisma: PrismaService;
  let accessService: AccessService;
  let scope: ScopeService;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  const ids = {} as Record<
    'managerA' | 'a1' | 'a2' | 'b1' | 'employee' | 'lead' | 'report' | 'indirect' | 'peer' | 'siteXUser' | 'siteYUser',
    string
  >;

  const accessOf = (userId: string) => accessService.load({ userId, tenantId: tenant.id, sessionId: 'unused' });
  const visibleUsers = async (access: Access, permission: Permission) =>
    prisma.withTenant(tenant.id, async (tx) => {
      const where = await scope.userWhere(tx, access, permission);
      return (await tx.user.findMany({ where, select: { id: true } })).map((u) => u.id).sort();
    });
  const assertUser = (access: Access, permission: Permission, userId: string) =>
    prisma.withTenant(tenant.id, (tx) => scope.assertUser(tx, access, permission, userId));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    prisma = t.app.get(PrismaService);
    accessService = t.app.get(AccessService);
    scope = t.app.get(ScopeService);
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    for (const key of Object.keys({ managerA: 0, a1: 0, a2: 0, b1: 0, employee: 0, lead: 0, report: 0, indirect: 0, peer: 0, siteXUser: 0, siteYUser: 0 })) {
      ids[key as keyof typeof ids] = (await seedUser(owner, tenant.id)).id;
    }
    await placeUser(owner, tenant.id, ids.managerA, { teamId: org.teamA.id, departmentId: org.department.id });
    await placeUser(owner, tenant.id, ids.a1, { teamId: org.teamA.id, departmentId: org.department.id });
    await placeUser(owner, tenant.id, ids.a2, { teamId: org.teamA.id, departmentId: org.department.id });
    await placeUser(owner, tenant.id, ids.b1, { teamId: org.teamB.id });
    await placeUser(owner, tenant.id, ids.employee, { teamId: org.teamA.id });
    await placeUser(owner, tenant.id, ids.report, { managerId: ids.lead });
    await placeUser(owner, tenant.id, ids.indirect, { managerId: ids.report });
    await placeUser(owner, tenant.id, ids.siteXUser, { siteId: org.siteX.id });
    await placeUser(owner, tenant.id, ids.siteYUser, { siteId: org.siteY.id });

    await assignRole(owner, tenant.id, ids.managerA, 'MANAGER', 'TEAM', org.teamA.id);
    await assignRole(owner, tenant.id, ids.employee, 'EMPLOYEE', 'SELF');
    await assignRole(owner, tenant.id, ids.lead, 'MANAGER', 'REPORTS');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('limits a manager of Team A to Team A', async () => {
    const access = await accessOf(ids.managerA);
    expect(await visibleUsers(access, 'attendance:read')).toEqual([ids.managerA, ids.a1, ids.a2, ids.employee].sort());
    await expect(assertUser(access, 'attendance:read', ids.a1)).resolves.toMatchObject({ id: ids.a1 });
    await expect(assertUser(access, 'attendance:read', ids.b1)).rejects.toBeInstanceOf(OutOfScopeError);
  });

  it('limits an employee to their own data', async () => {
    const access = await accessOf(ids.employee);
    expect(await visibleUsers(access, 'attendance:read')).toEqual([ids.employee]);
    await expect(assertUser(access, 'attendance:read', ids.employee)).resolves.toMatchObject({ id: ids.employee });
    await expect(assertUser(access, 'attendance:read', ids.a1)).rejects.toBeInstanceOf(OutOfScopeError);
  });

  it('refuses a permission the actor does not hold at any scope', async () => {
    const access = await accessOf(ids.employee);
    await expect(visibleUsers(access, 'users:read')).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(assertUser(access, 'users:read', ids.employee)).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  it('derives manager scope from reporting lines, direct and indirect, and nothing else', async () => {
    const access = await accessOf(ids.lead);
    expect(await visibleUsers(access, 'leave:approve')).toEqual([ids.report, ids.indirect].sort());
    await expect(assertUser(access, 'leave:approve', ids.peer)).rejects.toBeInstanceOf(OutOfScopeError);
    await expect(assertUser(access, 'leave:approve', ids.lead)).rejects.toBeInstanceOf(OutOfScopeError);
  });

  it('stops at a cycle in the reporting line', async () => {
    const [x, y] = [await seedUser(owner, tenant.id), await seedUser(owner, tenant.id)];
    await placeUser(owner, tenant.id, x.id, { managerId: y.id });
    await placeUser(owner, tenant.id, y.id, { managerId: x.id });
    await assignRole(owner, tenant.id, x.id, 'MANAGER', 'REPORTS');
    expect(await visibleUsers(await accessOf(x.id), 'leave:read')).toEqual([y.id]);
  });

  it('covers a site from its site, its legal entity, and the tenant', async () => {
    const siteAdmin = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, siteAdmin.id, 'SITE_ADMIN', 'SITE', org.siteX.id);
    expect(await visibleUsers(await accessOf(siteAdmin.id), 'users:write')).toEqual([ids.siteXUser]);

    const entityHr = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, entityHr.id, 'HR_ADMIN', 'LEGAL_ENTITY', org.legalEntity.id);
    expect(await visibleUsers(await accessOf(entityHr.id), 'users:write')).toEqual([ids.siteXUser]);

    const tenantHr = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, tenantHr.id, 'HR_ADMIN');
    const all = await visibleUsers(await accessOf(tenantHr.id), 'users:write');
    expect(all).toEqual(expect.arrayContaining([ids.siteXUser, ids.siteYUser, ids.b1]));
  });

  it('covers a department', async () => {
    const head = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, head.id, 'MANAGER', 'DEPARTMENT', org.department.id);
    expect(await visibleUsers(await accessOf(head.id), 'users:read')).toEqual([ids.managerA, ids.a1, ids.a2].sort());
  });

  it('combines grants: two assignments reach the union of their scopes', async () => {
    const both = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, both.id, 'MANAGER', 'TEAM', org.teamB.id);
    await assignRole(owner, tenant.id, both.id, 'EMPLOYEE', 'SELF');
    expect(await visibleUsers(await accessOf(both.id), 'attendance:read')).toEqual([both.id, ids.b1].sort());
    expect(await visibleUsers(await accessOf(both.id), 'users:read')).toEqual([ids.b1]);
  });

  it('applies scope on an admin endpoint: a Site Admin unlocks only users at their site', async () => {
    const { cookie } = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
    const lock = (userId: string) =>
      runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: userId }, data: { lockedAt: new Date(), failedLoginCount: 10 } }));
    await lock(ids.siteXUser);
    await lock(ids.siteYUser);

    const inScope = await apiPost(t.server, `/admin/users/${ids.siteXUser}/unlock`).set('Cookie', cookie).expect(200);
    expect(bodyOf(inScope)).toEqual({ result: 'unlocked' });
    const outOfScope = await apiPost(t.server, `/admin/users/${ids.siteYUser}/unlock`).set('Cookie', cookie).expect(403);
    expect(problemOf(outOfScope).type).toBe('urn:task-tracker:problem:out-of-scope');
    const stillLocked = await runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: ids.siteYUser } }));
    expect(stillLocked.lockedAt).not.toBeNull();
  });
});
