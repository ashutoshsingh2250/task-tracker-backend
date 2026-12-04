import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { localDate } from '../../src/common/timezone.js';
import type { PrismaClient, RoleScope } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit, type OrgCollection, problemType } from '../support/org-fixtures.js';
import { assignRole, placeUser, seedSignedInUser, systemRoleId } from '../support/rbac-fixtures.js';
import { apiDelete, apiPost, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface InUse {
  type: string;
  status: number;
  title: string;
  detail: string;
  blockers: { kind: string; count: number }[];
}

const DAY = 24 * 60 * 60 * 1000;

describe('Org structure delete guards', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let cookie: string;

  const deactivate = (collection: OrgCollection, id: string) => apiDelete(t.server, `/${collection}/${id}`).set('Cookie', cookie);

  async function expectBlocked(collection: OrgCollection, id: string, blockers: { kind: string; count: number }[]): Promise<InUse> {
    const response = await deactivate(collection, id).expect(409);
    const problem = problemOf(response) as unknown as InUse;
    expect(problem.type).toBe(problemType('org-unit-in-use'));
    expect(problem.blockers).toEqual(blockers);
    return problem;
  }

  const deletedAt = (table: 'legalEntity' | 'site' | 'department' | 'team', id: string) =>
    runInTenant(owner, tenant.id, async (tx) => {
      const where = { where: { id }, select: { deletedAt: true } };
      switch (table) {
        case 'legalEntity':
          return (await tx.legalEntity.findUniqueOrThrow(where)).deletedAt;
        case 'site':
          return (await tx.site.findUniqueOrThrow(where)).deletedAt;
        case 'department':
          return (await tx.department.findUniqueOrThrow(where)).deletedAt;
        case 'team':
          return (await tx.team.findUniqueOrThrow(where)).deletedAt;
      }
    });

  async function assignAt(scope: RoleScope, scopeId: string): Promise<string> {
    const user = await seedUser(owner, tenant.id);
    return assignRole(owner, tenant.id, user.id, 'EMPLOYEE', scope, scopeId);
  }

  const removeAssignment = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.roleAssignment.delete({ where: { id } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    cookie = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('legal entity', () => {
    it('is blocked by a live site, then deactivates once the site is gone', async () => {
      const entity = await createUnit(t.server, cookie, 'legal-entities', {});
      const site = await createUnit(t.server, cookie, 'sites', { legalEntityId: entity });
      const problem = await expectBlocked('legal-entities', entity, [{ kind: 'sites', count: 1 }]);
      expect(problem).toMatchObject({ title: 'This legal entity is still in use', detail: 'It still has 1 site. Move, end, or remove them first.' });

      await deactivate('sites', site).expect(204);
      await deactivate('legal-entities', entity).expect(204);
      expect(await deletedAt('legalEntity', entity)).toBeInstanceOf(Date);
    });

    it('is blocked by a role assignment at its scope', async () => {
      const entity = await createUnit(t.server, cookie, 'legal-entities', {});
      const assignment = await assignAt('LEGAL_ENTITY', entity);
      await expectBlocked('legal-entities', entity, [{ kind: 'role-assignments', count: 1 }]);
      await removeAssignment(assignment);
      await deactivate('legal-entities', entity).expect(204);
    });
  });

  describe('site', () => {
    it('is blocked by active and invited users, but not deactivated ones', async () => {
      const site = await createUnit(t.server, cookie, 'sites', {});
      for (const status of ['ACTIVE', 'INVITED', 'DEACTIVATED'] as const) {
        await placeUser(owner, tenant.id, (await seedUser(owner, tenant.id, { status })).id, { siteId: site });
      }
      const problem = await expectBlocked('sites', site, [{ kind: 'active-users', count: 2 }]);
      expect(problem.detail).toBe('It still has 2 active or invited users. Move, end, or remove them first.');
      expect(await deletedAt('site', site)).toBeNull();
    });

    it('is blocked by an active geofence, but not an inactive one', async () => {
      const site = await createUnit(t.server, cookie, 'sites', {});
      const geofence = (active: boolean) =>
        runInTenant(owner, tenant.id, (tx) =>
          tx.geofence.create({ data: { tenantId: tenant.id, siteId: site, name: 'Gate', centerLat: 18.52, centerLng: 73.85, active } }),
        );
      await geofence(false);
      const live = await geofence(true);
      await expectBlocked('sites', site, [{ kind: 'geofences', count: 1 }]);
      await runInTenant(owner, tenant.id, (tx) => tx.geofence.update({ where: { id: live.id }, data: { active: false } }));
      await deactivate('sites', site).expect(204);
    });

    it('is blocked by an upcoming holiday in its timezone, but not a past one', async () => {
      const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
      const holiday = (offsetDays: number) =>
        runInTenant(owner, tenant.id, (tx) =>
          tx.holiday.create({
            data: {
              tenantId: tenant.id,
              siteId: site,
              name: 'Founders day',
              date: new Date(`${localDate(new Date(t.clock.now().getTime() + offsetDays * DAY), 'Asia/Kolkata')}T00:00:00Z`),
            },
          }),
        );
      await holiday(-30);
      const today = await holiday(0);
      await expectBlocked('sites', site, [{ kind: 'holidays', count: 1 }]);
      await runInTenant(owner, tenant.id, (tx) => tx.holiday.delete({ where: { id: today.id } }));
      await deactivate('sites', site).expect(204);
    });

    it('lists every blocker at once', async () => {
      const site = await createUnit(t.server, cookie, 'sites', {});
      await placeUser(owner, tenant.id, (await seedUser(owner, tenant.id)).id, { siteId: site });
      await assignAt('SITE', site);
      await assignAt('SITE', site);
      const problem = await expectBlocked('sites', site, [
        { kind: 'active-users', count: 1 },
        { kind: 'role-assignments', count: 2 },
      ]);
      expect(problem.detail).toBe('It still has 1 active or invited user and 2 role assignments. Move, end, or remove them first.');
    });

    it('refuses a new role assignment at a deactivated site', async () => {
      const site = await createUnit(t.server, cookie, 'sites', {});
      await deactivate('sites', site).expect(204);
      const user = await seedUser(owner, tenant.id);
      const response = await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', cookie)
        .send({ userId: user.id, roleId: await systemRoleId(owner, tenant.id, 'SITE_ADMIN'), scope: 'SITE', scopeId: site })
        .expect(400);
      expect(problemOf(response).errors).toEqual([{ field: 'scopeId', messages: ['The scope target does not exist.'] }]);
    });
  });

  describe('department', () => {
    it('is blocked by a subdepartment, a team, an active user, and a role assignment', async () => {
      const department = await createUnit(t.server, cookie, 'departments', {});
      const child = await createUnit(t.server, cookie, 'departments', { parentId: department });
      const team = await createUnit(t.server, cookie, 'teams', { departmentId: department });
      const user = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, user.id, { departmentId: department });
      const assignment = await assignAt('DEPARTMENT', department);
      await expectBlocked('departments', department, [
        { kind: 'departments', count: 1 },
        { kind: 'teams', count: 1 },
        { kind: 'active-users', count: 1 },
        { kind: 'role-assignments', count: 1 },
      ]);

      await deactivate('departments', child).expect(204);
      await deactivate('teams', team).expect(204);
      await placeUser(owner, tenant.id, user.id, { departmentId: null });
      await removeAssignment(assignment);
      await deactivate('departments', department).expect(204);
    });
  });

  describe('team', () => {
    it('is blocked by an active user and by a role assignment', async () => {
      const team = await createUnit(t.server, cookie, 'teams', {});
      const user = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, user.id, { teamId: team });
      await expectBlocked('teams', team, [{ kind: 'active-users', count: 1 }]);
      await placeUser(owner, tenant.id, user.id, { teamId: null });

      const assignment = await assignAt('TEAM', team);
      await expectBlocked('teams', team, [{ kind: 'role-assignments', count: 1 }]);
      await removeAssignment(assignment);
      await deactivate('teams', team).expect(204);
    });

    it('audits the deactivation with before and after, and writes nothing when refused', async () => {
      const team = await createUnit(t.server, cookie, 'teams', {});
      const user = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, user.id, { teamId: team });
      await deactivate('teams', team).expect(409);
      const actions = async () =>
        (await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ where: { entityId: team }, orderBy: { id: 'asc' } }))).map(
          (r) => ({ action: r.action, before: r.before, after: r.after }),
        );
      expect((await actions()).map((a) => a.action)).toEqual(['team.created']);

      await placeUser(owner, tenant.id, user.id, { teamId: null });
      await deactivate('teams', team).expect(204);
      const [, deactivated] = await actions();
      expect(deactivated.action).toBe('team.deactivated');
      expect(deactivated.before).not.toHaveProperty('deletedAt');
      expect((deactivated.after as { deletedAt: string }).deletedAt).toBe(t.clock.now().toISOString());
    });
  });
});
