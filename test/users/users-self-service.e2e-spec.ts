import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser } from '../support/auth-fixtures.js';
import { listAll, problemType } from '../support/org-fixtures.js';
import { placeUser, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';
import { roleAssignmentsOf, userRow } from '../support/user-fixtures.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;

describe('Self-service and directory', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let employee: Signed;
  let boss: Awaited<ReturnType<typeof seedUser>>;
  const fences = {} as { near: string; far: string; off: string; otherSite: string };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    employee = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    boss = await seedUser(owner, tenant.id);
    await placeUser(owner, tenant.id, employee.user.id, { siteId: org.siteX.id, teamId: org.teamA.id, managerId: boss.id });
    await runInTenant(owner, tenant.id, async (tx) => {
      const fence = (siteId: string, name: string, active = true) =>
        tx.geofence.create({ data: { tenantId: tenant.id, siteId, name, centerLat: '12.971599', centerLng: '77.594566', radiusM: 150, active } });
      fences.near = (await fence(org.siteX.id, 'A gate')).id;
      fences.far = (await fence(org.siteX.id, 'B yard')).id;
      fences.off = (await fence(org.siteX.id, 'C closed', false)).id;
      fences.otherSite = (await fence(org.siteY.id, 'D other')).id;
    });
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  describe('GET /users/me/context', () => {
    it("returns the caller's site with its timezone, team, manager name, and the site's active geofences", async () => {
      const response = await apiGet(t.server, '/users/me/context').set('Cookie', employee.cookie).expect(200);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(bodyOf(response)).toEqual({
        site: { id: org.siteX.id, name: org.siteX.name, address: null, timezone: 'Asia/Kolkata' },
        team: { id: org.teamA.id, name: org.teamA.name },
        managerName: boss.name,
        geofences: [
          { id: fences.near, name: 'A gate', center: { lat: 12.971599, lng: 77.594566 }, radiusM: 150 },
          { id: fences.far, name: 'B yard', center: { lat: 12.971599, lng: 77.594566 }, radiusM: 150 },
        ],
      });
    });

    it('works for a user with no role, and returns nulls when unplaced', async () => {
      const unplaced = await seedSignedInUser(owner, t.server, tenant);
      const body = bodyOf(await apiGet(t.server, '/users/me/context').set('Cookie', unplaced.cookie).expect(200));
      expect(body).toEqual({ site: null, team: null, managerName: null, geofences: [] });
    });

    it('hides a deactivated site and its geofences', async () => {
      const site = await runInTenant(owner, tenant.id, async (tx) => {
        const created = await tx.site.create({ data: { tenantId: tenant.id, name: `Closing ${randomUUID().slice(0, 6)}`, timezone: 'UTC', legalEntityId: org.legalEntity.id } });
        await tx.geofence.create({ data: { tenantId: tenant.id, siteId: created.id, name: 'Gone', centerLat: '1', centerLng: '1' } });
        return tx.site.update({ where: { id: created.id }, data: { deletedAt: new Date() } });
      });
      const placed = await seedSignedInUser(owner, t.server, tenant);
      await placeUser(owner, tenant.id, placed.user.id, { siteId: site.id });
      const body = bodyOf(await apiGet(t.server, '/users/me/context').set('Cookie', placed.cookie).expect(200));
      expect(body).toMatchObject({ site: null, geofences: [] });
    });

    it('needs a session', async () => {
      await apiGet(t.server, '/users/me/context').expect(401);
    });
  });

  describe('PATCH /users/me', () => {
    it('changes name, phone, locale, and timezone, and audits the change without personal values', async () => {
      const me = await seedSignedInUser(owner, t.server, tenant);
      const response = await apiPatch(t.server, '/users/me')
        .set('Cookie', me.cookie)
        .send({ name: 'Self renamed', phone: '+44 20 7946 0958', locale: 'hi', timezone: 'Europe/London' })
        .expect(200);
      expect(bodyOf(response)).toEqual({
        id: me.user.id,
        name: 'Self renamed',
        email: me.user.email,
        phone: '+442079460958',
        locale: 'hi',
        timezone: 'Europe/London',
      });
      const audit = (await auditActions(owner, tenant.id, me.user.id)).find((a) => a.action === 'user.self_updated')!;
      expect(audit.actorId).toBe(me.user.id);
      expect(audit.after).toMatchObject({ changed: ['name', 'phone', 'locale', 'timezone'] });
      expect(auditText(audit)).not.toContain('Self renamed');
      expect(auditText(audit)).not.toContain('7946');
    });

    it('rejects every field beyond the four, and changes nothing', async () => {
      const me = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
      const before = await userRow(owner, tenant.id, me.user.id);
      const attempts: Record<string, unknown>[] = [
        { email: `other-${randomUUID().slice(0, 6)}@example.test` },
        { status: 'ACTIVE' },
        { siteId: org.siteY.id },
        { departmentId: org.department.id },
        { teamId: org.teamB.id },
        { managerId: boss.id },
        { employeeCode: 'SELF-1' },
        { roleId: randomUUID() },
        { roles: ['TENANT_ADMIN'] },
        { tenantId: randomUUID() },
        { id: randomUUID() },
        { passwordHash: 'x' },
        { mfaEnabledAt: null },
        { name: 'Allowed', status: 'ACTIVE' },
      ];
      for (const body of attempts) {
        const response = await apiPatch(t.server, '/users/me').set('Cookie', me.cookie).send(body);
        expect(response.status, JSON.stringify(body)).toBe(400);
      }
      expect(await userRow(owner, tenant.id, me.user.id)).toEqual(before);
      expect(await roleAssignmentsOf(owner, tenant.id, me.user.id)).toEqual([{ scope: 'SELF', scopeId: null, role: { systemKey: 'EMPLOYEE' } }]);
      await apiPatch(t.server, '/users/me').set('Cookie', me.cookie).send({}).expect(400);
    });

    it('validates the values, and keeps phone unique in the tenant', async () => {
      const me = await seedSignedInUser(owner, t.server, tenant);
      const holder = await seedUser(owner, tenant.id, { phone: '+14155550123' });
      const patch = (body: Record<string, unknown>) => apiPatch(t.server, '/users/me').set('Cookie', me.cookie).send(body);
      for (const body of [{ name: '' }, { name: 'x'.repeat(201) }, { phone: '12345' }, { locale: 'fr' }, { timezone: 'Not/AZone' }]) {
        expect((await patch(body)).status, JSON.stringify(body)).toBe(400);
      }
      const taken = await patch({ phone: holder.phone });
      expect(taken.status).toBe(409);
      expect((taken.body as { type: string }).type).toBe(problemType('phone-taken'));
      await patch({ phone: null }).expect(200);
    });
  });

  describe('GET /users/directory', () => {
    it('returns only id and name, for active people in the tenant only', async () => {
      const tag = randomUUID().slice(0, 6);
      const active = await runInTenant(owner, tenant.id, (tx) =>
        tx.user.create({ data: { tenantId: tenant.id, email: `dir-a-${tag}@example.test`, name: `Directory ${tag} active`, phone: '+14155550111', employeeCode: `D-${tag}`, status: 'ACTIVE' } }),
      );
      const invited = await runInTenant(owner, tenant.id, (tx) =>
        tx.user.create({ data: { tenantId: tenant.id, email: `dir-i-${tag}@example.test`, name: `Directory ${tag} invited`, status: 'INVITED' } }),
      );
      await runInTenant(owner, tenant.id, (tx) =>
        tx.user.create({ data: { tenantId: tenant.id, email: `dir-d-${tag}@example.test`, name: `Directory ${tag} gone`, status: 'DEACTIVATED' } }),
      );
      const otherTenant = await seedTenant(owner);
      await runInTenant(owner, otherTenant.id, (tx) =>
        tx.user.create({ data: { tenantId: otherTenant.id, email: `dir-x-${tag}@example.test`, name: `Directory ${tag} elsewhere` } }),
      );

      const noRole = await seedSignedInUser(owner, t.server, tenant);
      const response = await apiGet(t.server, `/users/directory?q=${encodeURIComponent(`directory ${tag}`)}`).set('Cookie', noRole.cookie).expect(200);
      expect(bodyOf(response)).toEqual({ items: [{ id: active.id, name: active.name }], nextCursor: null });
      expect(JSON.stringify(response.body)).not.toMatch(/example\.test|4155550111|D-/);

      const everyone = await listAll<Record<string, unknown>>(t.server, noRole.cookie, '/users/directory', 2);
      expect(everyone.every((entry) => Object.keys(entry).sort().join() === 'id,name')).toBe(true);
      expect(new Set(everyone.map((entry) => entry.id)).size).toBe(everyone.length);
      expect(everyone.map((entry) => entry.name)).not.toContain(`Directory ${tag} elsewhere`);
      expect(everyone.map((entry) => entry.name)).not.toContain(`Directory ${tag} gone`);
      expect(everyone.map((entry) => entry.id)).not.toContain(invited.id);
      const statuses = await runInTenant(owner, tenant.id, (tx) =>
        tx.user.findMany({ where: { id: { in: everyone.map((entry) => String(entry.id)) } }, select: { status: true } }),
      );
      expect(new Set(statuses.map((s) => s.status))).toEqual(new Set(['ACTIVE']));
    });

    it('does not search by email or employee code', async () => {
      const tag = randomUUID().slice(0, 6);
      await runInTenant(owner, tenant.id, (tx) =>
        tx.user.create({ data: { tenantId: tenant.id, email: `hidden-${tag}@example.test`, name: 'Plain name', employeeCode: `HID-${tag}` } }),
      );
      for (const q of [`hidden-${tag}`, `HID-${tag}`]) {
        const body = bodyOf<{ items: unknown[] }>(await apiGet(t.server, `/users/directory?q=${q}`).set('Cookie', employee.cookie).expect(200));
        expect(body.items, q).toEqual([]);
      }
    });

    it('needs a session', async () => {
      await apiGet(t.server, '/users/directory').expect(401);
    });
  });
});
