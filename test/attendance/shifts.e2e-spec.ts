import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createShiftViaApi, daysFromToday, seedPlainUsers } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { listAll, problemType, unitName } from '../support/org-fixtures.js';
import { createCustomRole, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface ShiftView {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  overnight: boolean;
  durationMinutes: number;
  breakMinutes: number;
  graceMinutes: number;
  workingDays: string[];
  overtimeThresholdMinutes: number;
}

describe('Shifts', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let hrAdmin: string;

  const create = (body: Record<string, unknown>, cookie = admin) =>
    apiPost(t.server, '/shifts')
      .set('Cookie', cookie)
      .send({ name: unitName('Shift'), startTime: '09:00', endTime: '18:00', workingDays: ['MON'], ...body });
  const fieldsOf = async (body: Record<string, unknown>) => problemOf(await create(body).expect(400)).errors?.map((e) => e.field);
  const assign = (shiftId: string, userId: string, effectiveFrom: string, effectiveTo: string | null) =>
    apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId, shiftId, effectiveFrom, effectiveTo }).expect(201);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
    hrAdmin = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('keeps fixed shifts by default and permits bounded or unrestricted flexible starts', async () => {
    expect(bodyOf<ShiftView>(await create({}).expect(201))).toMatchObject({ flexWindowMinutes: null, halfDayPercent: 50 });
    const shift = bodyOf<ShiftView>(await create({ flexWindowMinutes: 0, halfDayPercent: 60 }).expect(201));
    expect(shift).toMatchObject({ flexWindowMinutes: 0, halfDayPercent: 60 });
    const changed = await apiPatch(t.server, '/shifts/' + shift.id).set('Cookie', admin).send({ flexWindowMinutes: 90 }).expect(200);
    expect(bodyOf<ShiftView>(changed)).toMatchObject({ flexWindowMinutes: 90 });
    expect(await fieldsOf({ flexWindowMinutes: 960 })).toContain('flexWindowMinutes');
    expect(await fieldsOf({ halfDayPercent: 101 })).toContain('halfDayPercent');
  });

  it('creates a day shift, stores working days as their complement, and audits it', async () => {
    const shift = bodyOf<ShiftView>(
      await create({ name: ' General ', breakMinutes: 60, graceMinutes: 10, overtimeThresholdMinutes: 30, workingDays: ['FRI', 'MON', 'TUE', 'WED', 'THU'] }, hrAdmin).expect(201),
    );
    expect(shift).toMatchObject({
      name: 'General',
      startTime: '09:00',
      endTime: '18:00',
      overnight: false,
      durationMinutes: 540,
      breakMinutes: 60,
      graceMinutes: 10,
      workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
      overtimeThresholdMinutes: 30,
    });
    const row = await runInTenant(owner, tenant.id, (tx) => tx.shift.findUniqueOrThrow({ where: { id: shift.id } }));
    expect(row).toMatchObject({ startMinute: 540, endMinute: 1080, weeklyOff: ['SAT', 'SUN'] });
    const [audit] = await auditActions(owner, tenant.id, shift.id);
    expect(audit).toMatchObject({ action: 'shift.created', entityType: 'Shift', after: { name: 'General', workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'] } });
  });

  it('allows overnight shifts up to 16 hours', async () => {
    const night = bodyOf<ShiftView>(await create({ startTime: '22:00', endTime: '06:00', breakMinutes: 30 }).expect(201));
    expect(night).toMatchObject({ overnight: true, durationMinutes: 480 });
    expect(bodyOf<ShiftView>(await create({ startTime: '18:00', endTime: '10:00' }).expect(201)).durationMinutes).toBe(960);
    expect(bodyOf<ShiftView>(await create({ startTime: '06:00', endTime: '22:00' }).expect(201)).durationMinutes).toBe(960);
  });

  it('rejects a shift over 16 hours, a break as long as the shift, and malformed values', async () => {
    expect(await fieldsOf({ startTime: '06:00', endTime: '22:01' })).toEqual(['endTime']);
    expect(await fieldsOf({ startTime: '18:00', endTime: '10:01' })).toEqual(['endTime']);
    expect(await fieldsOf({ startTime: '08:00', endTime: '08:00' })).toEqual(['endTime']);
    expect(await fieldsOf({ startTime: '09:00', endTime: '10:00', breakMinutes: 60 })).toEqual(['breakMinutes']);
    expect(await fieldsOf({ startTime: '23:00', endTime: '01:00', breakMinutes: 150 })).toEqual(['breakMinutes']);
    expect(await fieldsOf({ startTime: '9:00' })).toEqual(['startTime']);
    expect(await fieldsOf({ endTime: '24:00' })).toEqual(['endTime']);
    expect(await fieldsOf({ breakMinutes: -1 })).toEqual(['breakMinutes']);
    expect(await fieldsOf({ graceMinutes: 121 })).toEqual(['graceMinutes']);
    expect(await fieldsOf({ overtimeThresholdMinutes: 481 })).toEqual(['overtimeThresholdMinutes']);
    expect(await fieldsOf({ workingDays: [] })).toEqual(['workingDays']);
    expect(await fieldsOf({ workingDays: ['MON', 'MON'] })).toEqual(['workingDays']);
    expect(await fieldsOf({ workingDays: ['MONDAY'] })).toEqual(['workingDays']);
    expect(await fieldsOf({ name: '  ' })).toEqual(['name']);
  });

  it('checks the merged times and break on update, and audits before and after', async () => {
    const id = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '13:00', breakMinutes: 30 });
    const fields = async (body: object) =>
      problemOf(await apiPatch(t.server, `/shifts/${id}`).set('Cookie', admin).send(body).expect(400)).errors?.map((e) => e.field);
    expect(await fields({ endTime: '09:30' })).toEqual(['breakMinutes']);
    expect(await fields({ startTime: '20:00' })).toEqual(['endTime']);
    expect(await fields({})).toEqual(['name']);

    const updated = bodyOf<ShiftView>(
      await apiPatch(t.server, `/shifts/${id}`).set('Cookie', admin).send({ endTime: '17:00', workingDays: ['SAT', 'SUN'] }).expect(200),
    );
    expect(updated).toMatchObject({ startTime: '09:00', endTime: '17:00', durationMinutes: 480, workingDays: ['SAT', 'SUN'] });
    const audit = (await auditActions(owner, tenant.id, id)).find((a) => a.action === 'shift.updated');
    expect(audit).toMatchObject({ before: { endTime: '13:00', durationMinutes: 240 }, after: { endTime: '17:00', workingDays: ['SAT', 'SUN'] } });
  });

  it('keeps names unique among live shifts, ignoring case, and frees a deactivated name', async () => {
    const name = unitName('Morning');
    const id = await createShiftViaApi(t.server, admin, { name });
    expect(problemOf(await create({ name: name.toUpperCase() }).expect(409)).type).toBe(problemType('shift-name-taken'));
    const other = await createShiftViaApi(t.server, admin);
    await apiPatch(t.server, `/shifts/${other}`).set('Cookie', admin).send({ name: name.toLowerCase() }).expect(409);
    await apiPatch(t.server, `/shifts/${id}`).set('Cookie', admin).send({ name, graceMinutes: 5 }).expect(200);

    await apiDelete(t.server, `/shifts/${id}`).set('Cookie', admin).expect(204);
    await create({ name }).expect(201);
  });

  it('needs attendance:configure at tenant scope to change shifts, and org:read to read them', async () => {
    const org = await seedOrg(owner, tenant.id);
    const siteAdmin = (await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id)).cookie;
    const role = await createCustomRole(owner, tenant.id, ['attendance:configure']);
    const siteConfigurer = (await seedSignedInUser(owner, t.server, tenant, { roleId: role }, 'SITE', org.siteX.id)).cookie;
    const employee = (await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF')).cookie;
    const id = await createShiftViaApi(t.server, admin);

    expect(problemOf(await create({}, siteAdmin).expect(403)).type).toBe(problemType('permission-denied'));
    expect(problemOf(await create({}, siteConfigurer).expect(403)).type).toBe(problemType('out-of-scope'));
    expect(problemOf(await apiPatch(t.server, `/shifts/${id}`).set('Cookie', siteConfigurer).send({ graceMinutes: 1 }).expect(403)).type).toBe(
      problemType('out-of-scope'),
    );
    expect(problemOf(await apiDelete(t.server, `/shifts/${id}`).set('Cookie', siteConfigurer).expect(403)).type).toBe(problemType('out-of-scope'));
    await apiGet(t.server, `/shifts/${id}`).set('Cookie', siteAdmin).expect(200);
    expect((await listAll<ShiftView>(t.server, siteAdmin, '/shifts')).map((s) => s.id)).toContain(id);
    await apiGet(t.server, '/shifts').set('Cookie', employee).expect(403);
  });

  it('refuses to deactivate a shift with a current or future assignment, and allows it once only past ones remain', async () => {
    const [current, future, past] = await seedPlainUsers(owner, tenant.id, 3);
    const id = await createShiftViaApi(t.server, admin);
    await assign(id, past, daysFromToday(-30), daysFromToday(-1));
    const currentAssignment = bodyOf<{ id: string }>(await assign(id, current, daysFromToday(-3), null)).id;
    const futureAssignment = bodyOf<{ id: string }>(await assign(id, future, daysFromToday(5), daysFromToday(9))).id;

    const refused = await apiDelete(t.server, `/shifts/${id}`).set('Cookie', admin).expect(409);
    expect(problemOf(refused)).toMatchObject({ type: problemType('shift-in-use'), assignmentCount: 2 });

    await apiDelete(t.server, `/shift-assignments/${futureAssignment}`).set('Cookie', admin).expect(204);
    expect(problemOf(await apiDelete(t.server, `/shifts/${id}`).set('Cookie', admin).expect(409))).toMatchObject({ assignmentCount: 1 });

    await apiPatch(t.server, `/shift-assignments/${currentAssignment}`).set('Cookie', admin).send({ effectiveTo: daysFromToday(0) }).expect(200);
    expect(problemOf(await apiDelete(t.server, `/shifts/${id}`).set('Cookie', admin).expect(409))).toMatchObject({ assignmentCount: 1 });

    // Two days on, the current assignment has ended. Sessions from before have expired by then.
    t.clock.advance(2 * 24 * 60 * 60 * 1000);
    try {
      const later = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
      await apiDelete(t.server, `/shifts/${id}`).set('Cookie', later).expect(204);
    } finally {
      t.clock.advance(-2 * 24 * 60 * 60 * 1000);
    }

    await apiGet(t.server, `/shifts/${id}`).set('Cookie', admin).expect(404);
    expect((await listAll<ShiftView>(t.server, admin, '/shifts')).map((s) => s.id)).not.toContain(id);
    const [fresh] = await seedPlainUsers(owner, tenant.id, 1);
    const late = await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: fresh, shiftId: id, effectiveFrom: daysFromToday(10) }).expect(400);
    expect(problemOf(late).errors?.map((e) => e.field)).toEqual(['shiftId']);
    const audits = await auditActions(owner, tenant.id, id);
    expect(audits.at(-1)).toMatchObject({ action: 'shift.deactivated', after: { deletedAt: expect.any(String) as unknown } });
  });
});
