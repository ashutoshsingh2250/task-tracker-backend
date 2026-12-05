import { DiscoveryModule } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi, seedPlainUsers } from '../support/attendance-fixtures.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { createUnit, listAll } from '../support/org-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { registeredRoutes } from '../support/routes.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

/** Tenant B's attendance configuration, as seen from tenant A. */
describe('Attendance configuration tenant isolation', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Awaited<ReturnType<typeof seedTenant>>;
  let b: Awaited<ReturnType<typeof seedTenant>>;
  let adminA: string;
  let adminB: string;
  const bIds = {} as { site: string; geofence: string; shift: string; user: string; assignment: string; holiday: string; siteHoliday: string };
  const tested = new Set<string>();
  const record = (method: string, path: string) => tested.add(`${method} ${path}`);

  beforeAll(async () => {
    t = await createTestApp({ imports: [DiscoveryModule] });
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedTenant(owner);
    b = await seedTenant(owner);
    adminA = (await seedSignedInUser(owner, t.server, a, 'TENANT_ADMIN')).cookie;
    adminB = (await seedSignedInUser(owner, t.server, b, 'TENANT_ADMIN')).cookie;

    bIds.site = await createUnit(t.server, adminB, 'sites', {});
    bIds.geofence = await createGeofenceViaApi(t.server, adminB, bIds.site);
    bIds.shift = await createShiftViaApi(t.server, adminB);
    [bIds.user] = await seedPlainUsers(owner, b.id, 1, { siteId: bIds.site });
    bIds.assignment = bodyOf<{ id: string }>(
      await apiPost(t.server, '/shift-assignments').set('Cookie', adminB).send({ userId: bIds.user, shiftId: bIds.shift, effectiveFrom: '2040-01-01' }).expect(201),
    ).id;
    bIds.holiday = bodyOf<{ id: string }>(await apiPost(t.server, '/holidays').set('Cookie', adminB).send({ name: 'B day', date: '2040-01-01' }).expect(201)).id;
    bIds.siteHoliday = bodyOf<{ id: string }>(
      await apiPost(t.server, '/holidays').set('Cookie', adminB).send({ name: 'B site day', date: '2040-01-02', siteId: bIds.site }).expect(201),
    ).id;
    await apiPatch(t.server, '/attendance-policy').set('Cookie', adminB).send({ accuracyThresholdM: 42 }).expect(200);
    await apiPatch(t.server, `/sites/${bIds.site}/attendance-policy`).set('Cookie', adminB).send({ outsideFencePolicy: 'BLOCK' }).expect(200);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it("answers 404 for tenant B's site geofences and site policy, and changes nothing", async () => {
    const fences = `/sites/${bIds.site}/geofences`;
    await apiGet(t.server, fences).set('Cookie', adminA).expect(404);
    await apiPost(t.server, fences).set('Cookie', adminA).send({ name: 'Planted', center: { lat: 1, lng: 1 } }).expect(404);
    await apiGet(t.server, `${fences}/${bIds.geofence}`).set('Cookie', adminA).expect(404);
    await apiPatch(t.server, `${fences}/${bIds.geofence}`).set('Cookie', adminA).send({ radiusM: 5000 }).expect(404);
    await apiDelete(t.server, `${fences}/${bIds.geofence}`).set('Cookie', adminA).expect(404);
    await apiGet(t.server, `/sites/${bIds.site}/attendance-policy`).set('Cookie', adminA).expect(404);
    await apiPatch(t.server, `/sites/${bIds.site}/attendance-policy`).set('Cookie', adminA).send({ outsideFencePolicy: 'ALLOW' }).expect(404);

    const siteA = await createUnit(t.server, adminA, 'sites', {});
    await apiGet(t.server, `/sites/${siteA}/geofences/${bIds.geofence}`).set('Cookie', adminA).expect(404);

    for (const method of ['get', 'post']) {
      record(method, '/sites/:siteId/geofences');
    }
    for (const method of ['get', 'patch', 'delete']) {
      record(method, '/sites/:siteId/geofences/:geofenceId');
    }
    record('get', '/sites/:siteId/attendance-policy');
    record('patch', '/sites/:siteId/attendance-policy');
  });

  it("keeps each tenant's attendance policy to itself", async () => {
    const policyA = bodyOf<{ overrides: object }>(await apiGet(t.server, '/attendance-policy').set('Cookie', adminA).expect(200));
    expect(policyA.overrides).toEqual({});
    await apiPatch(t.server, '/attendance-policy').set('Cookie', adminA).send({ accuracyThresholdM: 77 }).expect(200);
    const policyB = bodyOf<{ overrides: object }>(await apiGet(t.server, '/attendance-policy').set('Cookie', adminB).expect(200));
    expect(policyB.overrides).toEqual({ accuracyThresholdM: 42 });
    record('get', '/attendance-policy');
    record('patch', '/attendance-policy');
  });

  it("answers 404 for tenant B's shifts, assignments, and holidays, and leaves them out of lists", async () => {
    await apiGet(t.server, `/shifts/${bIds.shift}`).set('Cookie', adminA).expect(404);
    await apiPatch(t.server, `/shifts/${bIds.shift}`).set('Cookie', adminA).send({ name: 'Taken over' }).expect(404);
    await apiDelete(t.server, `/shifts/${bIds.shift}`).set('Cookie', adminA).expect(404);
    expect((await listAll<{ id: string }>(t.server, adminA, '/shifts')).map((s) => s.id)).not.toContain(bIds.shift);

    await apiPatch(t.server, `/shift-assignments/${bIds.assignment}`).set('Cookie', adminA).send({ effectiveTo: '2040-01-02' }).expect(404);
    await apiDelete(t.server, `/shift-assignments/${bIds.assignment}`).set('Cookie', adminA).expect(404);
    expect(await listAll(t.server, adminA, `/shift-assignments?userId=${bIds.user}`)).toEqual([]);
    expect((await listAll<{ id: string }>(t.server, adminA, '/shift-assignments')).map((s) => s.id)).not.toContain(bIds.assignment);

    for (const id of [bIds.holiday, bIds.siteHoliday]) {
      await apiGet(t.server, `/holidays/${id}`).set('Cookie', adminA).expect(404);
      await apiPatch(t.server, `/holidays/${id}`).set('Cookie', adminA).send({ name: 'Taken over' }).expect(404);
      await apiDelete(t.server, `/holidays/${id}`).set('Cookie', adminA).expect(404);
    }
    const holidays = (await listAll<{ id: string }>(t.server, adminA, '/holidays')).map((h) => h.id);
    expect(holidays).not.toContain(bIds.holiday);
    expect(holidays).not.toContain(bIds.siteHoliday);

    for (const method of ['get', 'patch', 'delete']) {
      record(method, '/shifts/:shiftId');
      record(method, '/holidays/:holidayId');
    }
    record('get', '/shifts');
    record('get', '/holidays');
    record('get', '/shift-assignments');
    record('patch', '/shift-assignments/:assignmentId');
    record('delete', '/shift-assignments/:assignmentId');
  });

  it("does not let tenant A assign tenant B's shifts or people, or add holidays to B's sites", async () => {
    const shiftA = await createShiftViaApi(t.server, adminA);
    const [userA] = await seedPlainUsers(owner, a.id, 1);
    const fields = (response: Parameters<typeof problemOf>[0]) => problemOf(response).errors?.map((e) => e.field);

    expect(fields(await apiPost(t.server, '/shift-assignments').set('Cookie', adminA).send({ userId: userA, shiftId: bIds.shift, effectiveFrom: '2040-02-01' }).expect(400))).toEqual(['shiftId']);
    await apiPost(t.server, '/shift-assignments').set('Cookie', adminA).send({ userId: bIds.user, shiftId: shiftA, effectiveFrom: '2040-02-01' }).expect(404);
    expect(
      fields(await apiPost(t.server, '/shift-assignments/bulk').set('Cookie', adminA).send({ userIds: [userA, bIds.user], shiftId: shiftA, effectiveFrom: '2040-02-01' }).expect(400)),
    ).toEqual(['userIds']);
    expect(fields(await apiPost(t.server, '/holidays').set('Cookie', adminA).send({ name: 'Planted', date: '2040-01-02', siteId: bIds.site }).expect(400))).toEqual(['siteId']);
    await apiPost(t.server, '/holidays').set('Cookie', adminA).send({ name: 'A day', date: '2040-01-01' }).expect(201);
    await apiPost(t.server, '/shifts').set('Cookie', adminA).send({ name: 'Same name allowed', startTime: '09:00', endTime: '17:00', workingDays: ['MON'] }).expect(201);
    await apiPost(t.server, '/shift-assignments').set('Cookie', adminA).send({ userId: userA, shiftId: shiftA, effectiveFrom: '2040-02-01' }).expect(201);

    record('post', '/shifts');
    record('post', '/shift-assignments');
    record('post', '/shift-assignments/bulk');
    record('post', '/holidays');
  });

  it('covers every attendance configuration route', () => {
    const attendanceRoutes = registeredRoutes(t.app)
      .filter((route) => /^\/(attendance-policy|shifts|shift-assignments|holidays)\b|^\/sites\/:siteId\/(geofences|attendance-policy)\b/.test(route.path))
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(attendanceRoutes).toHaveLength(24);
    expect([...tested].sort()).toEqual(attendanceRoutes);
  });

  it("keeps tenant B's rows invisible and unwritable from tenant A's context, and from no context", async () => {
    const reads = await prisma.withTenant(a.id, async (tx) => [
      await tx.geofence.findMany({ where: { id: bIds.geofence } }),
      await tx.shift.findMany({ where: { id: bIds.shift } }),
      await tx.shiftAssignment.findMany({ where: { id: bIds.assignment } }),
      await tx.holiday.findMany({ where: { id: { in: [bIds.holiday, bIds.siteHoliday] } } }),
    ]);
    expect(reads).toEqual([[], [], [], []]);

    const updates = await prisma.withTenant(a.id, async (tx) => [
      await tx.geofence.updateMany({ where: { id: bIds.geofence }, data: { active: false } }),
      await tx.shift.updateMany({ where: { id: bIds.shift }, data: { deletedAt: new Date() } }),
      await tx.shiftAssignment.deleteMany({ where: { id: bIds.assignment } }),
      await tx.holiday.deleteMany({ where: { id: bIds.holiday } }),
      await tx.site.updateMany({ where: { id: bIds.site }, data: { outsideFencePolicy: 'ALLOW', attendancePolicy: {} } }),
    ]);
    expect(updates.map((u) => u.count)).toEqual([0, 0, 0, 0, 0]);

    await expect(
      prisma.withTenant(a.id, (tx) => tx.geofence.create({ data: { tenantId: b.id, siteId: bIds.site, name: 'Planted', centerLat: 1, centerLng: 1 } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) =>
        tx.shift.create({ data: { tenantId: b.id, name: 'Planted', startMinute: 540, endMinute: 1020, weeklyOff: [] } }),
      ),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) => tx.holiday.create({ data: { tenantId: b.id, name: 'Planted', date: new Date('2040-03-01T00:00:00Z') } })),
    ).rejects.toThrow(/row-level security policy/);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, b.id, (tx) => tx.geofence.count());
      const noContext = [await app.geofence.count(), await app.shift.count(), await app.shiftAssignment.count(), await app.holiday.count()];
      expect(noContext).toEqual([0, 0, 0, 0]);
    } finally {
      await app.$disconnect();
    }

    const intact = await runInTenant(owner, b.id, async (tx) => [
      await tx.geofence.findUniqueOrThrow({ where: { id: bIds.geofence } }),
      await tx.shift.findUniqueOrThrow({ where: { id: bIds.shift } }),
      await tx.shiftAssignment.count({ where: { id: bIds.assignment } }),
      await tx.holiday.count({ where: { id: { in: [bIds.holiday, bIds.siteHoliday] } } }),
      await tx.site.findUniqueOrThrow({ where: { id: bIds.site } }),
    ] as const);
    expect([intact[0].active, intact[0].radiusM, intact[1].deletedAt, intact[2], intact[3], intact[4].outsideFencePolicy]).toEqual([true, 100, null, 1, 2, 'BLOCK']);
  });
});
