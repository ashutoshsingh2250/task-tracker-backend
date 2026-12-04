import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createShiftViaApi, daysFromToday, seedPlainUsers } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { listAll, problemType } from '../support/org-fixtures.js';
import { createCustomRole, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Assignment {
  id: string;
  userId: string;
  shiftId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

describe('Shift assignments', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: string;
  let shift: string;
  let otherShift: string;

  const assign = (body: Record<string, unknown>, cookie = admin) =>
    apiPost(t.server, '/shift-assignments').set('Cookie', cookie).send({ shiftId: shift, ...body });
  const bulk = (body: Record<string, unknown>, cookie = admin) =>
    apiPost(t.server, '/shift-assignments/bulk').set('Cookie', cookie).send({ shiftId: shift, ...body });
  const assignmentsOf = (userIds: string[]) =>
    runInTenant(owner, tenant.id, (tx) => tx.shiftAssignment.findMany({ where: { userId: { in: userIds } } }));
  const fieldsOf = (response: { body: unknown }) => problemOf(response as never).errors?.map((e) => e.field);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
    shift = await createShiftViaApi(t.server, admin);
    otherShift = await createShiftViaApi(t.server, admin, { startTime: '22:00', endTime: '06:00', breakMinutes: 30 });
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('assigns a shift to a user, lists it, and audits it', async () => {
    const [user] = await seedPlainUsers(owner, tenant.id, 1);
    const created = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: '2027-01-01', effectiveTo: '2027-06-30' }).expect(201));
    expect(created).toMatchObject({ userId: user, shiftId: shift, effectiveFrom: '2027-01-01', effectiveTo: '2027-06-30' });

    const listed = await listAll<Assignment>(t.server, admin, `/shift-assignments?userId=${user}`);
    expect(listed.map((a) => a.id)).toEqual([created.id]);
    expect(await listAll(t.server, admin, `/shift-assignments?userId=${user}&activeOn=2027-07-01`)).toEqual([]);
    expect(await listAll(t.server, admin, `/shift-assignments?userId=${user}&activeOn=2027-06-30`)).toHaveLength(1);

    const [audit] = await auditActions(owner, tenant.id, created.id);
    expect(audit).toMatchObject({ action: 'shift_assignment.created', entityType: 'ShiftAssignment', after: { effectiveFrom: '2027-01-01', userId: user } });
  });

  it('validates dates, the shift, and the user', async () => {
    const [user] = await seedPlainUsers(owner, tenant.id, 1);
    const [gone] = await seedPlainUsers(owner, tenant.id, 1, { status: 'DEACTIVATED' });
    const [invited] = await seedPlainUsers(owner, tenant.id, 1, { status: 'INVITED' });

    expect(fieldsOf(await assign({ userId: user, effectiveFrom: '2027-03-10', effectiveTo: '2027-03-09' }).expect(400))).toEqual(['effectiveTo']);
    expect(fieldsOf(await assign({ userId: user, effectiveFrom: '2027-02-30' }).expect(400))).toEqual(['effectiveFrom']);
    expect(fieldsOf(await assign({ userId: user, effectiveFrom: '2027-03-10T00:00:00Z' }).expect(400))).toEqual(['effectiveFrom']);
    expect(fieldsOf(await assign({ userId: user, shiftId: org.siteX.id, effectiveFrom: '2027-03-10' }).expect(400))).toEqual(['shiftId']);
    await assign({ userId: org.siteX.id, effectiveFrom: '2027-03-10' }).expect(404);
    expect(fieldsOf(await assign({ userId: gone, effectiveFrom: '2027-03-10' }).expect(400))).toEqual(['userId']);
    await assign({ userId: invited, effectiveFrom: '2027-03-10', effectiveTo: '2027-03-10' }).expect(201);
  });

  it('rejects overlapping ranges for the same user, open-ended ones included, and allows adjacent ones', async () => {
    const [user, other] = await seedPlainUsers(owner, tenant.id, 2);
    const first = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: '2027-01-01', effectiveTo: '2027-01-10' }).expect(201));

    const overlap = await assign({ userId: user, shiftId: otherShift, effectiveFrom: '2027-01-10', effectiveTo: '2027-01-20' }).expect(409);
    expect(problemOf(overlap)).toMatchObject({
      type: problemType('shift-assignment-overlap'),
      conflicts: [{ userId: user, assignmentId: first.id, shiftId: shift, effectiveFrom: '2027-01-01', effectiveTo: '2027-01-10' }],
    });
    await assign({ userId: user, effectiveFrom: '2026-12-01', effectiveTo: null }).expect(409);
    await assign({ userId: user, effectiveFrom: '2026-12-25', effectiveTo: '2027-01-01' }).expect(409);
    await assign({ userId: user, effectiveFrom: '2027-01-02', effectiveTo: '2027-01-03' }).expect(409);

    await assign({ userId: user, effectiveFrom: '2026-12-01', effectiveTo: '2026-12-31' }).expect(201);
    await assign({ userId: user, shiftId: otherShift, effectiveFrom: '2027-01-11' }).expect(201);
    await assign({ userId: user, effectiveFrom: '2030-05-01', effectiveTo: '2030-05-02' }).expect(409);
    await assign({ userId: other, effectiveFrom: '2027-01-05' }).expect(201);
    expect(await assignmentsOf([user])).toHaveLength(3);
  });

  it('lets only one of two concurrent overlapping assignments for a user through', async () => {
    for (let round = 0; round < 5; round += 1) {
      const [user] = await seedPlainUsers(owner, tenant.id, 1);
      const responses = await Promise.all([
        assign({ userId: user, effectiveFrom: '2027-02-01', effectiveTo: '2027-02-28' }),
        bulk({ userIds: [user], shiftId: otherShift, effectiveFrom: '2027-02-15' }),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await assignmentsOf([user])).toHaveLength(1);
    }
  });

  it('assigns in bulk, all or nothing, with one audit row per assignment', async () => {
    const users = await seedPlainUsers(owner, tenant.id, 3);
    const created = bodyOf<{ createdCount: number; assignments: Assignment[] }>(
      await bulk({ userIds: users, effectiveFrom: '2027-04-01' }).expect(201),
    );
    expect(created.createdCount).toBe(3);
    expect(created.assignments.map((a) => a.userId).sort()).toEqual([...users].sort());
    const audits = await runInTenant(owner, tenant.id, (tx) =>
      tx.auditLog.findMany({ where: { action: 'shift_assignment.created', entityId: { in: created.assignments.map((a) => a.id) } } }),
    );
    expect(audits).toHaveLength(3);
    expect(audits[0].after).toMatchObject({ bulk: true, bulkSize: 3 });

    const fresh = await seedPlainUsers(owner, tenant.id, 2);
    const overlap = await bulk({ userIds: [...fresh, users[1]], effectiveFrom: '2027-05-01', effectiveTo: '2027-05-31' }).expect(409);
    expect(problemOf(overlap)).toMatchObject({ conflicts: [{ userId: users[1] }] });
    expect(await assignmentsOf(fresh)).toEqual([]);

    const unknown = await bulk({ userIds: [...fresh, org.siteX.id], effectiveFrom: '2027-05-01' }).expect(400);
    expect(fieldsOf(unknown)).toEqual(['userIds']);
    const [gone] = await seedPlainUsers(owner, tenant.id, 1, { status: 'DEACTIVATED' });
    await bulk({ userIds: [...fresh, gone], effectiveFrom: '2027-05-01' }).expect(400);
    expect(await assignmentsOf(fresh)).toEqual([]);
  });

  it('accepts up to 500 users in one request and rejects more, or duplicates', async () => {
    const users = await seedPlainUsers(owner, tenant.id, 500);
    expect(fieldsOf(await bulk({ userIds: [...users, users[0]], effectiveFrom: '2027-06-01' }).expect(400))).toEqual(['userIds']);
    expect(fieldsOf(await bulk({ userIds: [users[0], users[0]], effectiveFrom: '2027-06-01' }).expect(400))).toEqual(['userIds']);
    expect(fieldsOf(await bulk({ userIds: [], effectiveFrom: '2027-06-01' }).expect(400))).toEqual(['userIds']);

    const created = bodyOf<{ createdCount: number }>(await bulk({ userIds: users, effectiveFrom: '2027-06-01' }).expect(201));
    expect(created.createdCount).toBe(500);
    expect(await assignmentsOf(users)).toHaveLength(500);
  }, 30_000);

  it('needs attendance:configure reaching every user, and assigns nobody when one is out of scope', async () => {
    const role = await createCustomRole(owner, tenant.id, ['attendance:configure', 'attendance:read']);
    const configurerX = (await seedSignedInUser(owner, t.server, tenant, { roleId: role }, 'SITE', org.siteX.id)).cookie;
    const atX = await seedPlainUsers(owner, tenant.id, 2, { siteId: org.siteX.id });
    const [atY] = await seedPlainUsers(owner, tenant.id, 1, { siteId: org.siteY.id });

    const refused = await bulk({ userIds: [...atX, atY], effectiveFrom: '2027-07-01' }, configurerX).expect(403);
    expect(problemOf(refused)).toMatchObject({ type: problemType('out-of-scope'), userIds: [atY] });
    expect(await assignmentsOf([...atX, atY])).toEqual([]);
    expect(problemOf(await assign({ userId: atY, effectiveFrom: '2027-07-01' }, configurerX).expect(403)).type).toBe(problemType('out-of-scope'));

    await bulk({ userIds: atX, effectiveFrom: '2027-07-01' }, configurerX).expect(201);
    const visible = await listAll<Assignment>(t.server, configurerX, '/shift-assignments');
    expect(new Set(visible.map((a) => a.userId))).toEqual(new Set(atX));

    const siteAdmin = (await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id)).cookie;
    expect(problemOf(await assign({ userId: atX[0], effectiveFrom: '2028-01-01' }, siteAdmin).expect(403)).type).toBe(problemType('permission-denied'));
    const theirs = bodyOf<Assignment>(await assign({ userId: atY, effectiveFrom: '2028-01-01' }).expect(201));
    await apiPatch(t.server, `/shift-assignments/${theirs.id}`).set('Cookie', configurerX).send({ effectiveTo: '2028-02-01' }).expect(403);
    await apiDelete(t.server, `/shift-assignments/${theirs.id}`).set('Cookie', configurerX).expect(403);
  });

  it("shows an employee only their own assignments", async () => {
    const employee = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const own = bodyOf<Assignment>(await assign({ userId: employee.user.id, effectiveFrom: '2027-08-01' }).expect(201));
    const visible = await listAll<Assignment>(t.server, employee.cookie, '/shift-assignments');
    expect(visible.map((a) => a.id)).toEqual([own.id]);
  });

  it('changes dates without overlapping, and only from today on, auditing before and after', async () => {
    const [user] = await seedPlainUsers(owner, tenant.id, 1);
    const started = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: daysFromToday(-10), effectiveTo: daysFromToday(500) }).expect(201));
    const later = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: daysFromToday(1000), effectiveTo: daysFromToday(1010) }).expect(201));
    const patch = (id: string, body: object) => apiPatch(t.server, `/shift-assignments/${id}`).set('Cookie', admin).send(body);

    expect(fieldsOf(await patch(started.id, { effectiveFrom: daysFromToday(-9) }).expect(400))).toEqual(['effectiveFrom']);
    expect(fieldsOf(await patch(started.id, { effectiveTo: daysFromToday(-1) }).expect(400))).toEqual(['effectiveTo']);
    expect(problemOf(await patch(started.id, { effectiveTo: daysFromToday(1005) }).expect(409))).toMatchObject({ conflicts: [{ assignmentId: later.id }] });
    expect(fieldsOf(await patch(later.id, { effectiveTo: daysFromToday(999) }).expect(400))).toEqual(['effectiveTo']);
    await patch(later.id, {}).expect(400);

    const ended = bodyOf<Assignment>(await patch(started.id, { effectiveTo: daysFromToday(0) }).expect(200));
    expect(ended.effectiveTo).toBe(daysFromToday(0));
    const moved = bodyOf<Assignment>(await patch(later.id, { effectiveFrom: daysFromToday(1), effectiveTo: null }).expect(200));
    expect(moved).toMatchObject({ effectiveFrom: daysFromToday(1), effectiveTo: null });

    const audit = (await auditActions(owner, tenant.id, started.id)).find((a) => a.action === 'shift_assignment.updated');
    expect(audit).toMatchObject({ before: { effectiveTo: daysFromToday(500) }, after: { effectiveTo: daysFromToday(0) } });
  });

  it('removes an assignment that has not started, and refuses one that has', async () => {
    const [user] = await seedPlainUsers(owner, tenant.id, 1);
    const today = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: daysFromToday(0), effectiveTo: daysFromToday(0) }).expect(201));
    const tomorrow = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: daysFromToday(1), effectiveTo: daysFromToday(3) }).expect(201));

    expect(problemOf(await apiDelete(t.server, `/shift-assignments/${today.id}`).set('Cookie', admin).expect(409)).type).toBe(
      problemType('shift-assignment-started'),
    );
    await apiDelete(t.server, `/shift-assignments/${tomorrow.id}`).set('Cookie', admin).expect(204);
    await apiDelete(t.server, `/shift-assignments/${tomorrow.id}`).set('Cookie', admin).expect(404);
    expect((await assignmentsOf([user])).map((a) => a.id)).toEqual([today.id]);
    const audits = await auditActions(owner, tenant.id, tomorrow.id);
    expect(audits.map((a) => a.action)).toEqual(['shift_assignment.created', 'shift_assignment.deleted']);
    expect(audits[1].before).toMatchObject({ effectiveFrom: daysFromToday(1) });
  });

  it("uses the user's site timezone for today", async () => {
    const site = await runInTenant(owner, tenant.id, (tx) =>
      tx.site.create({ data: { tenantId: tenant.id, name: `Far east ${Date.now()}`, timezone: 'Pacific/Kiritimati' } }),
    );
    const [user] = await seedPlainUsers(owner, tenant.id, 1, { siteId: site.id });
    const todayThere = daysFromToday(0, 'Pacific/Kiritimati');
    const assignment = bodyOf<Assignment>(await assign({ userId: user, effectiveFrom: todayThere }).expect(201));
    await apiDelete(t.server, `/shift-assignments/${assignment.id}`).set('Cookie', admin).expect(409);
  });
});
