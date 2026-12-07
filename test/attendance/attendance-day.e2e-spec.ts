import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceDayService } from '../../src/attendance/attendance-day.service.js';
import { addDays, localDate, weekdayOf, zonedInstant } from '../../src/common/timezone.js';
import type { DayPart, PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createShiftViaApi, seedPlainUsers } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit } from '../support/org-fixtures.js';
import { seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiDelete, apiPatch, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

const TZ = 'Asia/Kolkata';
const ALL_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];

/**
 * Day finalization, absence detection, and holiday, week-off, and leave handling (deliverable 8c). Tests
 * call the worker's per-tenant steps (sweepTenant, detectAbsences, drainRequests, finalizeDue), never the
 * sweep over every tenant: other files share the database, each with its own fake clock.
 */
describe('Attendance days', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminUserId: string;
  let adminEmail: string;
  let dayShift: string;
  let days: AttendanceDayService;

  const today = () => localDate(t.clock.now(), TZ);
  /** The Monday of the week before last, or of last week: every day of that week has closed. */
  const pastMonday = () => {
    let date = addDays(today(), -7);
    while (weekdayOf(date) !== 'MON') {
      date = addDays(date, -1);
    }
    return date;
  };
  const datesFrom = (from: string, to: string) => {
    const dates: string[] = [];
    for (let date = from; date <= to; date = addDays(date, 1)) {
      dates.push(date);
    }
    return dates;
  };

  /** An active user placed at the site, with an open active period (and so counted) from 09:00 on `since`. */
  async function person(siteId: string, options: { since: string; forTenant?: typeof tenant } = { since: '' }) {
    const forTenant = options.forTenant ?? tenant;
    const [id] = await seedPlainUsers(owner, forTenant.id, 1, { siteId, activeFrom: zonedInstant(options.since, 9 * 60, TZ) });
    return id;
  }

  /** Replaces the user's active periods; each is [start date and minute, end date and minute or null]. */
  async function setPeriods(userId: string, periods: [string, number, string | null, number][]) {
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.$executeRaw`DELETE FROM user_active_periods WHERE "userId" = ${userId}::uuid`;
      for (const [startDate, startMinute, endDate, endMinute] of periods) {
        await tx.userActivePeriod.create({
          data: {
            tenantId: tenant.id,
            userId,
            startedAt: zonedInstant(startDate, startMinute, TZ),
            endedAt: endDate === null ? null : zonedInstant(endDate, endMinute, TZ),
          },
        });
      }
    });
  }

  const periodsOf = (userId: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.userActivePeriod.findMany({ where: { userId }, orderBy: { startedAt: 'asc' } }));

  async function assign(userId: string, shiftId: string, effectiveFrom: string, cookie = admin) {
    await apiPost(t.server, '/shift-assignments').set('Cookie', cookie).send({ userId, shiftId, effectiveFrom }).expect(201);
  }

  const storedDays = (userId: string, forTenant = tenant) =>
    runInTenant(owner, forTenant.id, (tx) => tx.attendanceDay.findMany({ where: { userId }, orderBy: { workDate: 'asc' } }));
  const statuses = async (userId: string, forTenant = tenant) =>
    Object.fromEntries((await storedDays(userId, forTenant)).map((day) => [day.workDate.toISOString().slice(0, 10), day.status]));
  const requestsOf = (forTenant = tenant) =>
    runInTenant(owner, forTenant.id, (tx) => tx.attendanceRecomputeRequest.findMany({ orderBy: { createdAt: 'asc' } }));
  const clearRequests = () => runInTenant(owner, tenant.id, (tx) => tx.attendanceRecomputeRequest.deleteMany());

  async function holiday(date: string, siteId: string | null, cookie = admin) {
    return bodyOf<{ id: string }>(await apiPost(t.server, '/holidays').set('Cookie', cookie).send({ name: `Holiday ${randomUUID().slice(0, 6)}`, date, siteId }).expect(201)).id;
  }

  async function approvedLeave(userId: string, startDate: string, endDate: string, parts: { start?: DayPart; end?: DayPart } = {}) {
    await runInTenant(owner, tenant.id, async (tx) => {
      const type = await tx.leaveType.create({
        data: { tenantId: tenant.id, name: `Casual ${randomUUID().slice(0, 6)}`, code: randomUUID().slice(0, 6), accrual: 'MONTHLY', accrualDays: 1 },
      });
      await tx.leaveRequest.create({
        data: {
          tenantId: tenant.id,
          userId,
          leaveTypeId: type.id,
          startDate: new Date(`${startDate}T00:00:00Z`),
          endDate: new Date(`${endDate}T00:00:00Z`),
          startDayPart: parts.start ?? 'FULL',
          endDayPart: parts.end ?? 'FULL',
          days: 1,
          status: 'APPROVED',
          decidedAt: new Date(),
          decidedById: adminUserId,
        },
      });
    });
  }

  async function punchAt(userId: string, siteId: string, type: 'IN' | 'OUT', workDate: string, minute: number) {
    await runInTenant(owner, tenant.id, (tx) =>
      tx.punch.create({
        data: {
          tenantId: tenant.id,
          userId,
          type,
          serverTime: zonedInstant(workDate, minute, TZ),
          lat: 18.5204,
          lng: 73.8567,
          accuracyM: 10,
          withinGeofence: true,
          status: 'ACCEPTED',
          flags: [],
          source: 'WEB',
          idempotencyKey: randomUUID(),
          siteId,
          workDate: new Date(`${workDate}T00:00:00Z`),
        },
      }),
    );
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    days = t.app.get(AttendanceDayService);
    // Some tests move the clock by hours; sessions must outlast that.
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    admin = signedIn.cookie;
    adminUserId = signedIn.user.id;
    dayShift = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60 });
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('absence detection', () => {
    it('records ABSENT on closed working days and WEEKOFF on days off, nothing for today or later, audited as SYSTEM', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);

      expect(await days.detectAbsences(tenant.id)).toBeGreaterThanOrEqual(7);
      const expected = Object.fromEntries(
        datesFrom(monday, addDays(today(), -1)).map((date) => [date, ['SAT', 'SUN'].includes(weekdayOf(date)) ? 'WEEKOFF' : 'ABSENT']),
      );
      expect(await statuses(user)).toEqual(expected);
      const stored = await storedDays(user);
      expect(stored.every((day) => day.punchCount === 0 && day.shiftId === dayShift && day.finalizedAt === null)).toBe(true);
      expect((await auditActions(owner, tenant.id, stored[0].id)).map((a) => [a.action, a.actorType])).toEqual([['attendance_day.computed', 'SYSTEM']]);
    });

    it('is idempotent: a second run stores and audits nothing', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: monday });
      await assign(user, dayShift, monday);
      await days.detectAbsences(tenant.id);
      const first = await storedDays(user);
      const audits = await auditActions(owner, tenant.id);

      expect(await days.detectAbsences(tenant.id)).toBe(0);
      expect(await storedDays(user)).toEqual(first);
      expect(await auditActions(owner, tenant.id)).toHaveLength(audits.length);
    });

    it('does not count days before a new joiner became active, or before the assignment starts', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const joiner = await person(site, { since: addDays(monday, 2) });
      const late = await person(site, { since: addDays(monday, -7) });
      await assign(joiner, dayShift, monday);
      await assign(late, dayShift, addDays(monday, 4));

      await days.detectAbsences(tenant.id);
      expect(Object.keys(await statuses(joiner))[0]).toBe(addDays(monday, 2));
      expect(Object.keys(await statuses(late))[0]).toBe(addDays(monday, 4));
    });

    it('stops on the date the active period ended, and never counts invited users', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const leaver = await person(site, { since: addDays(monday, -7) });
      await assign(leaver, dayShift, monday);
      await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: leaver }, data: { status: 'DEACTIVATED' } }));
      await setPeriods(leaver, [[addDays(monday, -7), 9 * 60, addDays(monday, 3), 15 * 60]]);
      const [invited] = await seedPlainUsers(owner, tenant.id, 1, { siteId: site, status: 'INVITED' });
      await assign(invited, dayShift, monday);

      await days.detectAbsences(tenant.id);
      expect(await statuses(leaver)).toEqual({ [monday]: 'ABSENT', [addDays(monday, 1)]: 'ABSENT', [addDays(monday, 2)]: 'ABSENT' });
      expect(await storedDays(invited)).toEqual([]);
    });

    it('still records a worked day on the deactivation date; only absences stop there', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const leaver = await person(site, { since: addDays(monday, -7) });
      await assign(leaver, dayShift, monday);
      await punchAt(leaver, site, 'IN', addDays(monday, 3), 9 * 60);
      await punchAt(leaver, site, 'OUT', addDays(monday, 3), 18 * 60);
      await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: leaver }, data: { status: 'DEACTIVATED' } }));
      await setPeriods(leaver, [[addDays(monday, -7), 9 * 60, addDays(monday, 3), 19 * 60]]);

      await days.detectAbsences(tenant.id);
      expect(await days.recompute({ tenantId: tenant.id, userId: leaver, workDate: addDays(monday, 3) })).toBe('stored');
      expect(await statuses(leaver)).toEqual({
        [monday]: 'ABSENT',
        [addDays(monday, 1)]: 'ABSENT',
        [addDays(monday, 2)]: 'ABSENT',
        [addDays(monday, 3)]: 'PRESENT',
      });

      // The same through the API: punches today, then deactivated today.
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await punchAt(user, site, 'IN', today(), 9 * 60);
      await punchAt(user, site, 'OUT', today(), 10 * 60);
      await apiPost(t.server, `/users/${user}/deactivate`).set('Cookie', admin).send({}).expect(200);
      expect((await periodsOf(user)).every((period) => period.endedAt !== null)).toBe(true);
      await days.recompute({ tenantId: tenant.id, userId: user, workDate: today() });
      expect((await statuses(user))[today()]).toBe('HALF_DAY');
    });

    it('records nothing in either of two gaps between active periods', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await setPeriods(user, [
        [addDays(monday, -7), 9 * 60, addDays(monday, 1), 15 * 60],
        [addDays(monday, 3), 10 * 60, addDays(monday, 4), 12 * 60],
        [addDays(monday, 6), 8 * 60, null, 0],
      ]);

      await days.detectAbsences(tenant.id);
      const gaps = [addDays(monday, 1), addDays(monday, 2), addDays(monday, 4), addDays(monday, 5)];
      const expected = Object.fromEntries(
        datesFrom(monday, addDays(today(), -1))
          .filter((date) => !gaps.includes(date))
          .map((date) => [date, ['SAT', 'SUN'].includes(weekdayOf(date)) ? 'WEEKOFF' : 'ABSENT']),
      );
      expect(await statuses(user)).toEqual(expected);

      // A recompute of a gap date (for example from a config change) stores nothing either.
      await days.recompute({ tenantId: tenant.id, userId: user, workDate: addDays(monday, 2) });
      expect(Object.keys(await statuses(user))).not.toContain(addDays(monday, 2));
    });

    it('records HOLIDAY on a site or tenant-wide holiday, and LEAVE on approved full-day leave only', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await holiday(monday, site);
      await approvedLeave(user, addDays(monday, 1), addDays(monday, 1));
      // Half days are deliverable 10's: the first half of Wednesday leaves the day ABSENT.
      await approvedLeave(user, addDays(monday, 2), addDays(monday, 2), { start: 'FIRST_HALF', end: 'FIRST_HALF' });
      // Leave over a week-off day: leave comes first.
      await approvedLeave(user, addDays(monday, 4), addDays(monday, 5), { end: 'FULL' });

      await days.detectAbsences(tenant.id);
      expect(await statuses(user)).toMatchObject({
        [monday]: 'HOLIDAY',
        [addDays(monday, 1)]: 'LEAVE',
        [addDays(monday, 2)]: 'ABSENT',
        [addDays(monday, 3)]: 'ABSENT',
        [addDays(monday, 4)]: 'LEAVE',
        [addDays(monday, 5)]: 'LEAVE',
        [addDays(monday, 6)]: 'WEEKOFF',
      });
    });

    it('waits for an overnight shift to close before recording its date', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const night = await createShiftViaApi(t.server, admin, { startTime: '22:00', endTime: '06:00', breakMinutes: 30, workingDays: ALL_WEEK });
      const workDate = today();
      const user = await person(site, { since: addDays(workDate, -1) });
      await assign(user, night, workDate);

      // The shift ends at 06:00 the next day; with the 3-hour buffer the date closes at 09:00.
      const closesAt = zonedInstant(addDays(workDate, 1), 9 * 60, TZ);
      t.clock.advance(closesAt.getTime() - t.clock.now().getTime() - 60_000);
      await days.detectAbsences(tenant.id);
      expect(await statuses(user)).toEqual({});

      t.clock.advance(60_000);
      await days.detectAbsences(tenant.id);
      expect(await statuses(user)).toEqual({ [workDate]: 'ABSENT' });
    });
  });

  describe('punches on days off', () => {
    it('lets punches decide the status on a holiday, leave, or week-off day, and flags the day for review', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await holiday(monday, site);
      await approvedLeave(user, addDays(monday, 1), addDays(monday, 1));
      const saturday = addDays(monday, 5);
      for (const date of [monday, addDays(monday, 1), saturday]) {
        await punchAt(user, site, 'IN', date, 9 * 60);
        await punchAt(user, site, 'OUT', date, 18 * 60);
        await days.recompute({ tenantId: tenant.id, userId: user, workDate: date });
      }
      const stored = Object.fromEntries((await storedDays(user)).map((day) => [day.workDate.toISOString().slice(0, 10), [day.status, day.reviewFlags]]));
      expect(stored).toEqual({
        [monday]: ['PRESENT', ['WORKED_ON_HOLIDAY']],
        [addDays(monday, 1)]: ['PRESENT', ['WORKED_ON_LEAVE']],
        [saturday]: ['PRESENT', ['WORKED_ON_WEEKOFF']],
      });
    });
  });

  describe('finalization', () => {
    it('finalizes days older than the regularization window; a recompute or config change never changes them', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      await apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).send({ regularizationWindowDays: 1 }).expect(200);
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await days.detectAbsences(tenant.id);

      expect(await days.finalizeDue(tenant.id)).toBeGreaterThanOrEqual(1);
      const stored = await storedDays(user);
      // With a 1-day window, a date is final from local midnight two days later.
      const latestFinal = addDays(today(), -2);
      for (const day of stored) {
        const date = day.workDate.toISOString().slice(0, 10);
        expect(day.finalizedAt !== null, date).toBe(date <= latestFinal);
      }
      const mondayDay = stored[0];
      expect((await auditActions(owner, tenant.id, mondayDay.id)).map((a) => a.action)).toEqual(['attendance_day.computed', 'attendance_day.finalized']);
      expect(await days.finalizeDue(tenant.id)).toBe(0);

      await holiday(monday, site);
      await days.drainRequests(tenant.id);
      expect(await days.recompute({ tenantId: tenant.id, userId: user, workDate: monday })).toBe('finalized');
      await punchAt(user, site, 'IN', monday, 9 * 60);
      expect(await days.recompute({ tenantId: tenant.id, userId: user, workDate: monday })).toBe('finalized');
      expect((await storedDays(user))[0]).toEqual(mondayDay);
      // finalizeDue also finalizes the due days of the earlier tests' users in this tenant.
    }, 30_000);
  });

  describe('configuration changes', () => {
    it('stores a recompute request with a holiday change and nudges the worker; the drain applies it', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await days.detectAbsences(tenant.id);
      await clearRequests();
      const drains = t.recompute.drains.length;

      const id = await holiday(addDays(monday, 1), site);
      expect(await requestsOf()).toMatchObject([
        { siteId: site, userId: null, fromDate: new Date(`${addDays(monday, 1)}T00:00:00Z`), toDate: new Date(`${addDays(monday, 1)}T00:00:00Z`), reason: 'holiday.created' },
      ]);
      expect(t.recompute.drains.slice(drains)).toEqual([{ tenantId: tenant.id }]);
      await days.drainRequests(tenant.id);
      expect(await requestsOf()).toEqual([]);
      expect((await statuses(user))[addDays(monday, 1)]).toBe('HOLIDAY');

      await apiPatch(t.server, `/holidays/${id}`).set('Cookie', admin).send({ date: addDays(monday, 2) }).expect(200);
      expect((await requestsOf()).map((r) => r.fromDate.toISOString().slice(0, 10))).toEqual([addDays(monday, 1), addDays(monday, 2)]);
      await days.drainRequests(tenant.id);
      expect(await statuses(user)).toMatchObject({ [addDays(monday, 1)]: 'ABSENT', [addDays(monday, 2)]: 'HOLIDAY' });

      await apiDelete(t.server, `/holidays/${id}`).set('Cookie', admin).expect(204);
      await days.drainRequests(tenant.id);
      expect((await statuses(user))[addDays(monday, 2)]).toBe('ABSENT');
    });

    it('stores a per-user request with assignment changes, clipped to dates that can change', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await clearRequests();
      await assign(user, dayShift, monday);
      const tomorrowUtc = addDays(localDate(t.clock.now(), 'UTC'), 1);
      expect(await requestsOf()).toMatchObject([
        { userId: user, siteId: null, fromDate: new Date(`${monday}T00:00:00Z`), toDate: new Date(`${tomorrowUtc}T00:00:00Z`), reason: 'shift_assignment.created' },
      ]);
      await days.drainRequests(tenant.id);
      expect((await statuses(user))[monday]).toBe('ABSENT');

      const drains = t.recompute.drains.length;
      await clearRequests();
      await holiday(addDays(today(), 200), site);
      expect(await requestsOf()).toEqual([]);
      expect(t.recompute.drains).toHaveLength(drains);
    });

    it('keeps the change and its request while the queue is down, and the sweep catches up', async () => {
      const site = await createUnit(t.server, admin, 'sites', {});
      const monday = pastMonday();
      const user = await person(site, { since: addDays(monday, -7) });
      await assign(user, dayShift, monday);
      await days.detectAbsences(tenant.id);
      await days.drainRequests(tenant.id);

      t.recompute.failure = new Error('Connection is closed.');
      try {
        await holiday(addDays(monday, 3), site);
      } finally {
        t.recompute.failure = null;
      }
      expect(await requestsOf()).toHaveLength(1);
      expect((await statuses(user))[addDays(monday, 3)]).toBe('ABSENT');

      expect((await days.sweepTenant(tenant.id)).requests).toBeGreaterThanOrEqual(1);
      expect(await requestsOf()).toEqual([]);
      expect((await statuses(user))[addDays(monday, 3)]).toBe('HOLIDAY');
      // The sweep also finalizes the due days of the earlier tests' users in this tenant.
    }, 30_000);
  });

  describe('active periods', () => {
    const deactivate = (userId: string) => apiPost(t.server, `/users/${userId}/deactivate`).set('Cookie', admin).send({});
    const reactivate = (userId: string) => apiPost(t.server, `/users/${userId}/reactivate`).set('Cookie', admin);

    it('closes the period on deactivation and opens a new one on reactivation, across three gaps', async () => {
      const user = await seedUser(owner, tenant.id);
      // The fixture opens the first period at real time; start the history clearly after it.
      t.clock.advance(60 * 60_000);
      const marks: Date[] = [];
      for (let gap = 0; gap < 3; gap += 1) {
        admin = await signIn(t.server, tenant.slug, adminEmail);
        await deactivate(user.id).expect(200);
        marks.push(t.clock.now());
        t.clock.advance(60 * 60_000);
        await reactivate(user.id).expect(200);
        marks.push(t.clock.now());
        t.clock.advance(60 * 60_000);
      }

      const periods = await periodsOf(user.id);
      expect(periods).toHaveLength(4);
      expect(periods.slice(1).map((period) => period.startedAt)).toEqual([marks[1], marks[3], marks[5]]);
      expect(periods.map((period) => period.endedAt)).toEqual([marks[0], marks[2], marks[4], null]);
      expect(periods.every((period) => period.tenantId === tenant.id)).toBe(true);
    });

    it('returns a never-activated user to INVITED on reactivation and opens no period', async () => {
      const user = await seedUser(owner, tenant.id, { status: 'INVITED', password: null });
      await deactivate(user.id).expect(200);
      const back = bodyOf<{ status: string }>(await reactivate(user.id).expect(200));
      expect(back.status).toBe('INVITED');
      expect(await periodsOf(user.id)).toEqual([]);
    });

    it('keeps one open period when the same user is reactivated concurrently', async () => {
      const user = await seedUser(owner, tenant.id);
      t.clock.advance(60 * 60_000);
      admin = await signIn(t.server, tenant.slug, adminEmail);
      await deactivate(user.id).expect(200);
      t.clock.advance(60_000);

      const results = await Promise.all(Array.from({ length: 5 }, () => reactivate(user.id)));
      expect(results.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409]);
      const periods = await periodsOf(user.id);
      expect(periods.filter((period) => period.endedAt === null)).toHaveLength(1);
      expect(periods).toHaveLength(2);
    });
  });

  describe('tenant isolation', () => {
    // Two fresh tenants, not the shared one: the drain and detection then work on this test's rows only, so
    // the counts are exact and the run time does not grow with the earlier tests' users.
    it('keeps requests, absences, and holidays inside their tenant', async () => {
      const setUp = async () => {
        const forTenant = await seedTenant(owner);
        const cookie = (await seedSignedInUser(owner, t.server, forTenant, 'TENANT_ADMIN')).cookie;
        const site = await createUnit(t.server, cookie, 'sites', {});
        const shift = await createShiftViaApi(t.server, cookie, {});
        return { tenant: forTenant, cookie, site, shift };
      };
      const a = await setUp();
      const b = await setUp();
      const monday = pastMonday();
      const mine = await person(a.site, { since: addDays(monday, -7), forTenant: a.tenant });
      await assign(mine, a.shift, monday, a.cookie);
      const theirs = await person(b.site, { since: addDays(monday, -7), forTenant: b.tenant });
      await assign(theirs, b.shift, monday, b.cookie);
      await holiday(monday, null, b.cookie);

      // One request each for the assignments, one more in B for its holiday; A's drain leaves B's alone.
      const aRequests = await requestsOf(a.tenant);
      const bRequests = await requestsOf(b.tenant);
      expect(aRequests.map((r) => r.reason)).toEqual(['shift_assignment.created']);
      expect(bRequests.map((r) => r.reason)).toEqual(['shift_assignment.created', 'holiday.created']);
      expect(await days.drainRequests(a.tenant.id)).toBeGreaterThanOrEqual(1);
      expect(await requestsOf(a.tenant)).toEqual([]);
      expect(await requestsOf(b.tenant)).toEqual(bRequests);

      await days.detectAbsences(a.tenant.id);
      expect(await storedDays(theirs, b.tenant)).toEqual([]);
      const aDays = await storedDays(mine, a.tenant);
      expect(aDays.every((day) => day.tenantId === a.tenant.id)).toBe(true);
      expect((await statuses(mine, a.tenant))[monday]).toBe('ABSENT');

      await days.drainRequests(b.tenant.id);
      await days.detectAbsences(b.tenant.id);
      expect((await statuses(theirs, b.tenant))[monday]).toBe('HOLIDAY');
      expect(await storedDays(mine, a.tenant)).toEqual(aDays);
      // Neither tenant can read the other's rows, even by id.
      expect(await runInTenant(owner, a.tenant.id, (tx) => tx.attendanceDay.findMany({ where: { userId: theirs } }))).toEqual([]);
      expect(await runInTenant(owner, b.tenant.id, (tx) => tx.attendanceDay.findMany({ where: { userId: mine } }))).toEqual([]);
    }, 30_000);
  });
});
