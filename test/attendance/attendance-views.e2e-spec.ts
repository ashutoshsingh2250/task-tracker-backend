import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceDayService } from '../../src/attendance/attendance-day.service.js';
import { VIEW_LIMITS } from '../../src/attendance/attendance-views.service.js';
import { PunchRepository } from '../../src/attendance/punch.repository.js';
import { addDays, localDate, zonedInstant } from '../../src/common/timezone.js';
import type { AttendanceStatus, PrismaClient, PunchFlag, RoleScope } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import type { SystemRoleKey } from '../../src/rbac/system-roles.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi, seedPlainUsers } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, listAll } from '../support/org-fixtures.js';
import { placeUser, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiGet, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

const TZ = 'Asia/Kolkata';
const ALL_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const GATE = { lat: 18.5204, lng: 73.8567 };
/** About 120 km from the gate. */
const FAR = { lat: 19.076, lng: 72.8777 };
const FORBIDDEN_KEYS = ['lat', 'lng', 'position', 'selfieKey', 'deviceId', 'ip', 'userAgent', 'clientTime'];
const COMMENT = 'Checked against the gate log';

interface BoardEntry {
  userId: string;
  name: string;
  siteId: string | null;
  siteName: string | null;
  lastPunchAt: string;
  flagged: boolean;
}

interface RegisterEntry {
  id: string;
  workDate: string;
  status: string;
  user: { id: string; name: string };
}

interface QueueEntry {
  id: string;
  user: { id: string };
  flags: string[];
  accuracyM: number | null;
  distanceM: number | null;
  serverTime: string;
  hasSelfie: boolean;
}

interface DayBody {
  status: string;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  finalizedAt: string | null;
}

/** Every object key anywhere in a JSON value. */
function keysDeep(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap(keysDeep);
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysDeep(inner)]);
  }
  return [];
}

/**
 * Manager and admin attendance views and flagged-punch review (deliverable 8e). The fake clock is moved to
 * local noon first, so "today" has a morning to punch in. The tenant is shared, so assertions look for each
 * test's own people, or filter by a site or team only that test uses.
 */
describe('Attendance views and flagged-punch review', { timeout: 60_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminEmail: string;
  let adminId: string;
  let site: string;
  let gateFence: string;
  let dayShift: string;
  let days: AttendanceDayService;
  let punches: PunchRepository;

  const today = () => localDate(t.clock.now(), TZ);
  const daysAgo = (n: number) => addDays(today(), -n);
  const at = (date: string, minute: number) => zonedInstant(date, minute, TZ);
  const minutesAgo = (n: number) => new Date(t.clock.now().getTime() - n * 60_000);

  /** A signed-in user with a role, placed at the site. */
  async function approver(role: SystemRoleKey, scope: RoleScope = 'TENANT', scopeId: string | null = null, forTenant = tenant, siteId = site) {
    const signedIn = await seedSignedInUser(owner, t.server, forTenant, role, scope, scopeId);
    await placeUser(owner, forTenant.id, signedIn.user.id, { siteId });
    return { id: signedIn.user.id, cookie: signedIn.cookie };
  }

  /** A person without a sign-in, active from 40 days ago, optionally on the day shift. */
  async function subject(options: { managerId?: string; siteId?: string; teamId?: string; departmentId?: string; name?: string; shift?: boolean; forTenant?: typeof tenant } = {}) {
    const forTenant = options.forTenant ?? tenant;
    const [id] = await seedPlainUsers(owner, forTenant.id, 1, { siteId: options.siteId ?? site, activeFrom: at(daysAgo(40), 9 * 60) });
    await runInTenant(owner, forTenant.id, (tx) =>
      tx.user.update({
        where: { id },
        data: { managerId: options.managerId ?? null, teamId: options.teamId ?? null, departmentId: options.departmentId ?? null, ...(options.name ? { name: options.name } : {}) },
      }),
    );
    if (options.shift) {
      await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: id, shiftId: dayShift, effectiveFrom: daysAgo(40) }).expect(201);
      await runInTenant(owner, forTenant.id, (tx) => tx.attendanceRecomputeRequest.deleteMany({ where: { userId: id } }));
    }
    return id;
  }

  /** A device punch, saved directly. Returns its id. */
  async function punchAt(
    userId: string,
    type: 'IN' | 'OUT',
    workDate: string,
    serverTime: Date,
    options: { flags?: PunchFlag[]; rejected?: boolean; siteId?: string; selfieKey?: string; position?: { lat: number; lng: number }; forTenant?: typeof tenant } = {},
  ): Promise<string> {
    const forTenant = options.forTenant ?? tenant;
    const flags = options.flags ?? [];
    const punch = await runInTenant(owner, forTenant.id, (tx) =>
      tx.punch.create({
        data: {
          tenantId: forTenant.id,
          userId,
          type,
          serverTime,
          ...(options.position ?? GATE),
          accuracyM: flags.includes('LOW_ACCURACY') ? 180 : 12,
          withinGeofence: !flags.includes('OUTSIDE_GEOFENCE'),
          distanceM: flags.includes('OUTSIDE_GEOFENCE') ? 450 : 3,
          geofenceId: flags.includes('OUTSIDE_GEOFENCE') || forTenant !== tenant ? null : gateFence,
          status: options.rejected ? 'REJECTED' : flags.length > 0 ? 'FLAGGED' : 'ACCEPTED',
          rejectionReason: options.rejected ? 'OUTSIDE_GEOFENCE' : null,
          flags,
          source: 'WEB',
          idempotencyKey: randomUUID(),
          siteId: options.siteId ?? site,
          workDate: new Date(`${workDate}T00:00:00Z`),
          selfieKey: options.selfieKey ?? null,
          deviceId: 'device-test-1',
        },
      }),
    );
    return punch.id;
  }

  /** A signed-in employee who has consented, placed at the site, active and on a shift from 40 days ago: someone who can punch. */
  async function puncher(shiftId = dayShift) {
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const id = signedIn.user.id;
    await placeUser(owner, tenant.id, id, { siteId: site });
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.user.update({ where: { id }, data: { consentAt: new Date(), consentVersion: '2026-12-01' } });
      await tx.$executeRaw`DELETE FROM user_active_periods WHERE "userId" = ${id}::uuid`;
      await tx.userActivePeriod.create({ data: { tenantId: tenant.id, userId: id, startedAt: at(daysAgo(40), 9 * 60) } });
    });
    await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: id, shiftId, effectiveFrom: daysAgo(40) }).expect(201);
    await runInTenant(owner, tenant.id, (tx) => tx.attendanceRecomputeRequest.deleteMany({ where: { userId: id } }));
    return { id, cookie: signedIn.cookie };
  }

  /** A punch through the endpoint, at the gate unless told otherwise. */
  const punchVia = (cookie: string, type: 'IN' | 'OUT', position = GATE) =>
    apiPost(t.server, '/attendance/punch')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ type, ...position, accuracyM: 10, clientTime: t.clock.now().toISOString() });

  const selfieKeyFor = (userId: string, forTenant = tenant) => `tenants/${forTenant.id}/selfies/${userId}/${randomUUID()}.jpg`;
  const review = (cookie: string, punchId: string, decision: 'ACKNOWLEDGED' | 'REJECTED' = 'REJECTED', comment = COMMENT) =>
    apiPost(t.server, `/attendance/punches/${punchId}/review`).set('Cookie', cookie).send({ decision, comment });
  const board = (cookie: string, query = '') => listAll<BoardEntry>(t.server, cookie, `/attendance/live-board${query ? `?${query}` : ''}`);
  const boardIds = async (cookie: string, query = '') => (await board(cookie, query)).map((entry) => entry.userId);
  const register = (cookie: string, query: string) => listAll<RegisterEntry>(t.server, cookie, `/attendance/register?${query}`);
  const queue = (cookie: string, query = '') => listAll<QueueEntry>(t.server, cookie, `/attendance/flagged-punches${query ? `?${query}` : ''}`);
  const queueIds = async (cookie: string, query = '') => (await queue(cookie, query)).map((entry) => entry.id);
  const selfie = (cookie: string, punchId: string) => apiGet(t.server, `/attendance/punches/${punchId}/selfie`).set('Cookie', cookie);
  const dayMap = (cookie: string, userId: string, workDate: string) => apiGet(t.server, `/attendance/day-map?userId=${userId}&workDate=${workDate}`).set('Cookie', cookie);
  const dayOf = (userId: string, workDate: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findUnique({ where: { userId_workDate: { userId, workDate: new Date(`${workDate}T00:00:00Z`) } } }));
  const storeDay = (userId: string, workDate: string, status: AttendanceStatus = 'PRESENT', forTenant = tenant) =>
    runInTenant(owner, forTenant.id, (tx) =>
      tx.attendanceDay.create({ data: { tenantId: forTenant.id, userId, workDate: new Date(`${workDate}T00:00:00Z`), status, computedAt: new Date() } }),
    );
  const recompute = (userId: string, workDate: string) => days.recompute({ tenantId: tenant.id, userId, workDate });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    days = t.app.get(AttendanceDayService);
    punches = t.app.get(PunchRepository);
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    adminId = signedIn.user.id;
    admin = signedIn.cookie;
    site = await createUnit(t.server, admin, 'sites', {});
    gateFence = await createGeofenceViaApi(t.server, admin, site);
    dayShift = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60, workingDays: ALL_WEEK });
    // Local noon, so today's morning punches are in the past and the day shift is under way.
    const now = t.clock.now();
    let noon = zonedInstant(localDate(now, TZ), 12 * 60, TZ);
    if (noon <= now) {
      noon = zonedInstant(addDays(localDate(now, TZ), 1), 12 * 60, TZ);
    }
    t.clock.advance(noon.getTime() - now.getTime());
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('live board', () => {
    it("shows the people in scope whose last counted punch today is a check-in, with where and whether it was flagged, and nothing else", async () => {
      const manager = await approver('MANAGER', 'REPORTS');
      const checkedIn = await subject({ managerId: manager.id });
      const flaggedIn = await subject({ managerId: manager.id });
      const checkedOut = await subject({ managerId: manager.id });
      const yesterdayOnly = await subject({ managerId: manager.id });
      const rejectedIn = await subject({ managerId: manager.id });
      const reviewedOut = await subject({ managerId: manager.id });
      const notMine = await subject();
      const selfieKey = selfieKeyFor(checkedIn);

      const inAt = minutesAgo(150);
      await punchAt(checkedIn, 'IN', today(), inAt, { selfieKey });
      await punchAt(flaggedIn, 'IN', today(), minutesAgo(140), { flags: ['LOW_ACCURACY'] });
      await punchAt(checkedOut, 'IN', today(), minutesAgo(130));
      await punchAt(checkedOut, 'OUT', today(), minutesAgo(30));
      await punchAt(yesterdayOnly, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60));
      await punchAt(rejectedIn, 'IN', today(), minutesAgo(120), { rejected: true });
      // A check-out a reviewer rejected no longer counts, so the check-in before it is the last counted punch.
      await punchAt(reviewedOut, 'IN', today(), minutesAgo(110));
      const out = await punchAt(reviewedOut, 'OUT', today(), minutesAgo(20), { flags: ['OUTSIDE_GEOFENCE'] });
      await review(admin, out).expect(200);
      await punchAt(notMine, 'IN', today(), minutesAgo(100));

      const response = bodyOf<{ items: BoardEntry[]; asOf: string }>(await apiGet(t.server, '/attendance/live-board?limit=100').set('Cookie', manager.cookie).expect(200));
      expect(response.asOf).toBe(t.clock.now().toISOString());
      const seen = await board(manager.cookie);
      expect(seen.map((entry) => entry.userId).sort()).toEqual([checkedIn, flaggedIn, reviewedOut].sort());
      expect(seen.find((entry) => entry.userId === checkedIn)).toMatchObject({ siteId: site, lastPunchAt: inAt.toISOString(), flagged: false });
      expect(seen.find((entry) => entry.userId === flaggedIn)).toMatchObject({ flagged: true });
      expect(await boardIds(admin)).toEqual(expect.arrayContaining([checkedIn, flaggedIn, reviewedOut, notMine]));

      for (const body of [response, seen]) {
        expect(keysDeep(body).filter((key) => FORBIDDEN_KEYS.includes(key) || ['accuracyM', 'distanceM'].includes(key))).toEqual([]);
        expect(JSON.stringify(body)).not.toContain(selfieKey);
        expect(JSON.stringify(body)).not.toContain(String(GATE.lat));
      }
    });

    it('shows an employee only themselves, and filters by the site checked in at, the team, and the department', async () => {
      const employee = await approver('EMPLOYEE', 'SELF');
      await punchAt(employee.id, 'IN', today(), minutesAgo(90));
      expect(await boardIds(employee.cookie)).toEqual([employee.id]);

      const otherSite = await createUnit(t.server, admin, 'sites', {});
      const team = await createUnit(t.server, admin, 'teams', {});
      const department = await createUnit(t.server, admin, 'departments', {});
      const atOtherSite = await subject();
      const inTeam = await subject({ teamId: team });
      const inDepartment = await subject({ departmentId: department });
      await punchAt(atOtherSite, 'IN', today(), minutesAgo(80), { siteId: otherSite });
      await punchAt(inTeam, 'IN', today(), minutesAgo(80));
      await punchAt(inDepartment, 'IN', today(), minutesAgo(80));

      expect(await boardIds(admin, `siteId=${otherSite}`)).toEqual([atOtherSite]);
      expect(await boardIds(admin, `teamId=${team}`)).toEqual([inTeam]);
      expect(await boardIds(admin, `departmentId=${department}`)).toEqual([inDepartment]);
      expect((await board(admin, `siteId=${otherSite}`))[0]).toMatchObject({ siteId: otherSite });
    });

    it('pages in a stable order by site and name, unaffected by people checking in between pages', async () => {
      const boardSite = await createUnit(t.server, admin, 'sites', {});
      const names = ['Board B', 'Board C', 'Board D', 'Board E', 'Board F'];
      const people: string[] = [];
      for (const name of names) {
        const id = await subject({ siteId: boardSite, name });
        await punchAt(id, 'IN', today(), minutesAgo(60), { siteId: boardSite });
        people.push(id);
      }
      const path = `/attendance/live-board?siteId=${boardSite}&limit=2`;
      const first = bodyOf<{ items: BoardEntry[]; nextCursor: string }>(await apiGet(t.server, path).set('Cookie', admin).expect(200));
      expect(first.items.map((entry) => entry.name)).toEqual(['Board B', 'Board C']);

      const late = await subject({ siteId: boardSite, name: 'Board A' });
      await punchAt(late, 'IN', today(), minutesAgo(1), { siteId: boardSite });
      const rest: string[] = [];
      let cursor: string | null = first.nextCursor;
      while (cursor) {
        const page: { items: BoardEntry[]; nextCursor: string | null } = bodyOf(
          await apiGet(t.server, `${path}&cursor=${encodeURIComponent(cursor)}`).set('Cookie', admin).expect(200),
        );
        rest.push(...page.items.map((entry) => entry.name));
        cursor = page.nextCursor;
      }
      expect(rest).toEqual(['Board D', 'Board E', 'Board F']);
      expect((await board(admin, `siteId=${boardSite}`)).map((entry) => entry.name)).toEqual(['Board A', ...names]);
      await apiGet(t.server, `${path}&cursor=not-a-cursor`).set('Cookie', admin).expect(400);
    });
  });

  describe('register', () => {
    it('lists stored days of the people in scope; an employee sees only their own, and a userId out of scope is refused', async () => {
      const manager = await approver('MANAGER', 'REPORTS');
      const employee = await approver('EMPLOYEE', 'SELF');
      await placeUser(owner, tenant.id, employee.id, { siteId: site, managerId: manager.id });
      const report = await subject({ managerId: manager.id });
      const stranger = await subject();
      const date = daysAgo(3);
      await storeDay(employee.id, date, 'PRESENT');
      await storeDay(report, date, 'ABSENT');
      await storeDay(stranger, date, 'PRESENT');
      const selfieKey = selfieKeyFor(report);
      await punchAt(report, 'IN', daysAgo(4), at(daysAgo(4), 9 * 60), { selfieKey });

      const range = `from=${date}&to=${date}`;
      const managerView = await register(manager.cookie, range);
      expect(managerView.map((entry) => entry.user.id).sort()).toEqual([employee.id, report].sort());
      expect((await register(manager.cookie, `${range}&status=ABSENT`)).map((entry) => entry.user.id)).toEqual([report]);
      expect((await register(manager.cookie, `${range}&userId=${report}`)).map((entry) => entry.user.id)).toEqual([report]);
      expect(problemOf(await apiGet(t.server, `/attendance/register?${range}&userId=${stranger}`).set('Cookie', manager.cookie).expect(403)).type).toMatch(/out-of-scope$/);

      expect((await register(employee.cookie, `from=${daysAgo(10)}&to=${today()}`)).map((entry) => entry.user.id)).toEqual([employee.id]);
      await apiGet(t.server, `/attendance/register?${range}&userId=${report}`).set('Cookie', employee.cookie).expect(403);
      expect((await register(admin, range)).map((entry) => entry.user.id)).toEqual(expect.arrayContaining([employee.id, report, stranger]));

      const wide = await register(admin, `from=${daysAgo(10)}&to=${today()}&userId=${report}`);
      expect(keysDeep(wide).filter((key) => FORBIDDEN_KEYS.includes(key) || ['punches', 'accuracyM', 'distanceM'].includes(key))).toEqual([]);
      expect(JSON.stringify(wide)).not.toContain(selfieKey);
    });

    it(`accepts at most 62 days, and refuses a reversed range`, async () => {
      await apiGet(t.server, `/attendance/register?from=${daysAgo(61)}&to=${today()}`).set('Cookie', admin).expect(200);
      const tooLong = problemOf(await apiGet(t.server, `/attendance/register?from=${daysAgo(62)}&to=${today()}`).set('Cookie', admin).expect(400));
      expect(tooLong.errors?.map((e) => e.field)).toEqual(['to']);
      await apiGet(t.server, `/attendance/register?from=${today()}&to=${daysAgo(1)}`).set('Cookie', admin).expect(400);
      await apiGet(t.server, `/attendance/register?from=${today()}`).set('Cookie', admin).expect(400);
    });

    it('pages in a stable order by date, then name, unaffected by days added between pages', async () => {
      const team = await createUnit(t.server, admin, 'teams', {});
      const [b, c] = [await subject({ teamId: team, name: 'Register B' }), await subject({ teamId: team, name: 'Register C' })];
      const dates = [daysAgo(12), daysAgo(11), daysAgo(10)];
      for (const date of dates) {
        await storeDay(c, date);
        await storeDay(b, date);
      }
      const path = `/attendance/register?from=${dates[0]}&to=${dates[2]}&teamId=${team}&limit=2`;
      const first = bodyOf<{ items: RegisterEntry[]; nextCursor: string }>(await apiGet(t.server, path).set('Cookie', admin).expect(200));
      expect(first.items.map((entry) => [entry.workDate, entry.user.name])).toEqual([
        [dates[0], 'Register B'],
        [dates[0], 'Register C'],
      ]);

      const a = await subject({ teamId: team, name: 'Register A' });
      await storeDay(a, dates[0]);
      await storeDay(a, dates[2]);
      const rest: [string, string][] = [];
      let cursor: string | null = first.nextCursor;
      while (cursor) {
        const page: { items: RegisterEntry[]; nextCursor: string | null } = bodyOf(
          await apiGet(t.server, `${path}&cursor=${encodeURIComponent(cursor)}`).set('Cookie', admin).expect(200),
        );
        rest.push(...page.items.map((entry): [string, string] => [entry.workDate, entry.user.name]));
        cursor = page.nextCursor;
      }
      expect(rest).toEqual([
        [dates[1], 'Register B'],
        [dates[1], 'Register C'],
        [dates[2], 'Register A'],
        [dates[2], 'Register B'],
        [dates[2], 'Register C'],
      ]);
    });

    it('filters by a department and every department under it, as scope does', async () => {
      const parent = await createUnit(t.server, admin, 'departments', {});
      const child = await createUnit(t.server, admin, 'departments', { parentId: parent });
      const grandchild = await createUnit(t.server, admin, 'departments', { parentId: child });
      const sibling = await createUnit(t.server, admin, 'departments', {});
      const [inParent, inChild, inGrandchild, inSibling] = [
        await subject({ departmentId: parent }),
        await subject({ departmentId: child }),
        await subject({ departmentId: grandchild }),
        await subject({ departmentId: sibling }),
      ];
      const date = daysAgo(6);
      for (const id of [inParent, inChild, inGrandchild, inSibling]) {
        await storeDay(id, date);
        await punchAt(id, 'IN', today(), minutesAgo(45), { flags: ['LOW_ACCURACY'] });
      }
      const range = `from=${date}&to=${date}`;
      const ids = async (departmentId: string) => (await register(admin, `${range}&departmentId=${departmentId}`)).map((entry) => entry.user.id).sort();
      expect(await ids(parent)).toEqual([inParent, inChild, inGrandchild].sort());
      expect(await ids(child)).toEqual([inChild, inGrandchild].sort());
      expect(await ids(grandchild)).toEqual([inGrandchild]);
      // The board and the queue take the same filter.
      expect((await boardIds(admin, `departmentId=${child}`)).sort()).toEqual([inChild, inGrandchild].sort());
      expect((await queue(admin, `departmentId=${child}`)).map((entry) => entry.user.id).sort()).toEqual([inChild, inGrandchild].sort());
    });

    it('computes a corrected day from the correction in force, says so with the superseded count, and shows no request text', async () => {
      const person = await puncher();
      const date = daysAgo(3);
      const flaggedIn = await punchAt(person.id, 'IN', date, at(date, 9 * 60), { flags: ['LOW_ACCURACY'] });
      await punchAt(person.id, 'OUT', date, at(date, 18 * 60));
      await recompute(person.id, date);
      const reason = `Gate reader was down ${randomUUID()}`;
      const comment = `Matches the gate log ${randomUUID()}`;
      const correct = async (inMinute: number) => {
        const created = await apiPost(t.server, '/attendance/regularization-requests')
          .set('Cookie', person.cookie)
          .send({ workDate: date, correctionType: 'WRONG_TIMES', proposedIn: at(date, inMinute).toISOString(), proposedOut: at(date, 18 * 60).toISOString(), reason });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        const id = bodyOf<{ id: string }>(created).id;
        await apiPost(t.server, `/attendance/regularization-requests/${id}/approve`).set('Cookie', admin).send({ comment }).expect(200);
        return id;
      };
      const first = await correct(10 * 60);
      expect((await register(admin, `from=${date}&to=${date}&userId=${person.id}`))[0]).toMatchObject({ workedMinutes: 420, regularization: { applied: true, supersededCount: 0 } });
      await correct(9 * 60 + 30);

      const [entry] = await register(admin, `from=${date}&to=${date}&userId=${person.id}`);
      expect(entry).toMatchObject({ firstIn: at(date, 9 * 60 + 30).toISOString(), workedMinutes: 450, regularization: { applied: true, supersededCount: 1 } });
      expect(await dayOf(person.id, date)).toMatchObject({ firstIn: at(date, 9 * 60 + 30), workedMinutes: 450 });
      const firstPunches = await runInTenant(owner, tenant.id, (tx) => tx.punch.count({ where: { regularizationRequestId: first } }));
      expect(firstPunches).toBe(2);
      const text = JSON.stringify(await register(admin, `from=${date}&to=${date}`));
      expect(text).not.toContain(reason);
      expect(text).not.toContain(comment);

      await storeDay(person.id, daysAgo(4));
      expect((await register(admin, `from=${daysAgo(4)}&to=${daysAgo(4)}&userId=${person.id}`))[0]).toMatchObject({ regularization: { applied: false, supersededCount: 0 } });

      // Correction punches never reach the flagged queue; the database refuses a flagged one outright.
      const corrections = await runInTenant(owner, tenant.id, (tx) => tx.punch.findMany({ where: { userId: person.id, source: 'REGULARIZATION' }, select: { id: true } }));
      expect(corrections).toHaveLength(4);
      const queued = await queueIds(admin);
      expect(queued).toContain(flaggedIn);
      expect(queued.filter((id) => corrections.some((c) => c.id === id))).toEqual([]);
      await expect(
        runInTenant(owner, tenant.id, (tx) =>
          tx.punch.create({
            data: {
              tenantId: tenant.id,
              userId: person.id,
              type: 'IN',
              serverTime: t.clock.now(),
              occurredAt: t.clock.now(),
              status: 'FLAGGED',
              flags: ['LOW_ACCURACY'],
              source: 'REGULARIZATION',
              idempotencyKey: randomUUID(),
              workDate: new Date(`${date}T00:00:00Z`),
              regularizationRequestId: first,
            },
          }),
        ),
      ).rejects.toThrow(/punches_source_check/);
    });
  });

  describe('flagged-punch queue and review', () => {
    it('lists unreviewed flagged punches in scope with flags, distance, accuracy, and time; no position or selfie key', async () => {
      const manager = await approver('MANAGER', 'REPORTS');
      const report = await subject({ managerId: manager.id });
      const stranger = await subject();
      const selfieKey = selfieKeyFor(report);
      const serverTime = at(daysAgo(1), 9 * 60);
      const flagged = await punchAt(report, 'IN', daysAgo(1), serverTime, { flags: ['OUTSIDE_GEOFENCE', 'LOW_ACCURACY'], selfieKey });
      const accepted = await punchAt(report, 'OUT', daysAgo(1), at(daysAgo(1), 18 * 60));
      const blocked = await punchAt(report, 'IN', daysAgo(2), at(daysAgo(2), 9 * 60), { flags: ['OUTSIDE_GEOFENCE'], rejected: true });
      const reviewed = await punchAt(report, 'IN', daysAgo(3), at(daysAgo(3), 9 * 60), { flags: ['CLOCK_SKEW'] });
      const strangers = await punchAt(stranger, 'IN', daysAgo(1), serverTime, { flags: ['LOW_ACCURACY'] });
      await review(admin, reviewed, 'ACKNOWLEDGED').expect(200);

      await apiGet(t.server, '/attendance/flagged-punches').set('Cookie', manager.cookie).expect(200).expect('Cache-Control', 'no-store');
      const seen = await queue(manager.cookie);
      expect(seen.map((entry) => entry.id)).toEqual([flagged]);
      expect(seen[0]).toMatchObject({ user: { id: report }, flags: ['OUTSIDE_GEOFENCE', 'LOW_ACCURACY'], accuracyM: 180, distanceM: 450, serverTime: serverTime.toISOString(), hasSelfie: true });
      const all = await queueIds(admin);
      expect(all).toEqual(expect.arrayContaining([flagged, strangers]));
      for (const id of [accepted, blocked, reviewed]) {
        expect(all).not.toContain(id);
      }
      expect(keysDeep(seen).filter((key) => FORBIDDEN_KEYS.includes(key))).toEqual([]);
      expect(JSON.stringify(seen)).not.toContain(selfieKey);
      expect(problemOf(await apiGet(t.server, '/attendance/flagged-punches').set('Cookie', (await approver('EMPLOYEE', 'SELF')).cookie).expect(403)).type).toMatch(/permission-denied$/);
    });

    it.each([
      ['TENANT_ADMIN', 'TENANT'],
      ['HR_ADMIN', 'TENANT'],
      ['SITE_ADMIN', 'SITE'],
    ] as const)('a %s cannot review their own punch, or see it in the queue (scope %s)', async (role, scope) => {
      const self = await approver(role, scope, scope === 'SITE' ? site : null);
      const own = await punchAt(self.id, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60), { flags: ['LOW_ACCURACY'] });
      expect(problemOf(await review(self.cookie, own).expect(403)).type).toMatch(/self-review-forbidden$/);
      expect(problemOf(await review(self.cookie, own, 'ACKNOWLEDGED').expect(403)).type).toMatch(/self-review-forbidden$/);
      expect(await queueIds(self.cookie)).not.toContain(own);
      expect(await queueIds(admin)).toContain(own);
      expect(await auditActions(owner, tenant.id, own)).toEqual([]);
    });

    it('lets one of two concurrent reviews of a punch win; the other gets 409', async () => {
      const hr = await approver('HR_ADMIN');
      const person = await subject({ shift: true });
      const punch = await punchAt(person, 'IN', daysAgo(2), at(daysAgo(2), 9 * 60), { flags: ['LOW_ACCURACY'] });
      const [first, second] = await Promise.all([review(admin, punch, 'REJECTED'), review(hr.cookie, punch, 'ACKNOWLEDGED')]);
      expect([first.status, second.status].sort()).toEqual([200, 409]);
      expect(problemOf(first.status === 409 ? first : second).type).toMatch(/punch-already-reviewed$/);
      const reviews = await runInTenant(owner, tenant.id, (tx) => tx.punchReview.findMany({ where: { punchId: punch } }));
      expect(reviews).toHaveLength(1);
      expect(reviews[0].decision).toBe(first.status === 200 ? 'REJECTED' : 'ACKNOWLEDGED');
      const audit = (await auditActions(owner, tenant.id)).filter((row) => row.action === 'punch.reviewed' && (row.after as { punchId: string }).punchId === punch);
      expect(audit).toHaveLength(1);
      expect(problemOf(await review(admin, punch).expect(409)).type).toMatch(/punch-already-reviewed$/);
    });

    it('refuses a punch that is not flagged, a missing punch, an out-of-scope owner, and a short or long comment', async () => {
      const managerA = await approver('MANAGER', 'REPORTS');
      const report = await subject({ managerId: managerA.id });
      const other = await subject();
      const accepted = await punchAt(report, 'IN', daysAgo(2), at(daysAgo(2), 9 * 60));
      const blocked = await punchAt(report, 'IN', daysAgo(3), at(daysAgo(3), 9 * 60), { flags: ['OUTSIDE_GEOFENCE'], rejected: true });
      const othersFlagged = await punchAt(other, 'IN', daysAgo(2), at(daysAgo(2), 9 * 60), { flags: ['LOW_ACCURACY'] });
      const flagged = await punchAt(report, 'OUT', daysAgo(2), at(daysAgo(2), 18 * 60), { flags: ['LOW_ACCURACY'] });

      expect(problemOf(await review(managerA.cookie, accepted).expect(409)).type).toMatch(/punch-not-reviewable$/);
      expect(problemOf(await review(managerA.cookie, blocked).expect(409)).type).toMatch(/punch-not-reviewable$/);
      expect(problemOf(await review(managerA.cookie, othersFlagged).expect(403)).type).toMatch(/out-of-scope$/);
      await review(managerA.cookie, randomUUID()).expect(404);
      await review(managerA.cookie, flagged, 'REJECTED', 'no').expect(400);
      await review(managerA.cookie, flagged, 'REJECTED', '    ok    ').expect(400);
      await review(managerA.cookie, flagged, 'REJECTED', 'x'.repeat(501)).expect(400);
      await apiPost(t.server, `/attendance/punches/${flagged}/review`).set('Cookie', managerA.cookie).send({ decision: 'MAYBE', comment: COMMENT }).expect(400);
      await apiPost(t.server, `/attendance/punches/${flagged}/review`).set('Cookie', managerA.cookie).send({ decision: 'REJECTED', comment: COMMENT, userId: adminId }).expect(400);
      expect(await auditActions(owner, tenant.id, flagged)).toEqual([]);
      await review(managerA.cookie, flagged, 'ACKNOWLEDGED', 'x'.repeat(500)).expect(200);
    });

    it("recomputes the day when a punch is rejected, and leaves it as it is when one is acknowledged", async () => {
      const person = await subject({ shift: true });
      const date = daysAgo(2);
      await punchAt(person, 'IN', date, at(date, 9 * 60));
      const out = await punchAt(person, 'OUT', date, at(date, 18 * 60), { flags: ['OUTSIDE_GEOFENCE'] });
      await recompute(person, date);
      expect(await dayOf(person, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 480, punchCount: 2 });

      const rejected = bodyOf<{ review: { decision: string; comment: string }; day: DayBody }>(await review(admin, out).expect(200));
      expect(rejected.review).toMatchObject({ decision: 'REJECTED', comment: COMMENT });
      expect(rejected.day).toMatchObject({ status: 'INCOMPLETE', lastOut: null, workedMinutes: 0 });
      expect(await dayOf(person, date)).toMatchObject({ status: 'INCOMPLETE', punchCount: 1 });
      // The stale-day sweep agrees: the rejected punch is not counted there either.
      const stale = await runInTenant(owner, tenant.id, (tx) => punches.staleDays(tx, localDate(t.clock.now(), 'UTC')));
      expect(stale.filter((row) => row.userId === person)).toEqual([]);

      const other = daysAgo(3);
      await punchAt(person, 'IN', other, at(other, 9 * 60));
      const acknowledged = await punchAt(person, 'OUT', other, at(other, 18 * 60), { flags: ['LOW_ACCURACY'] });
      await recompute(person, other);
      const kept = bodyOf<{ day: DayBody }>(await review(admin, acknowledged, 'ACKNOWLEDGED').expect(200));
      expect(kept.day).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
    });

    it("rewrites today's stored day when its only check-in is rejected, and takes the person off the board", async () => {
      const person = await subject({ shift: true });
      const punch = await punchAt(person, 'IN', today(), minutesAgo(180), { flags: ['LOW_ACCURACY'] });
      await recompute(person, today());
      expect(await dayOf(person, today())).toMatchObject({ status: 'INCOMPLETE' });
      expect(await boardIds(admin)).toContain(person);

      const result = bodyOf<{ day: DayBody }>(await review(admin, punch).expect(200));
      expect(result.day).toMatchObject({ firstIn: null, workedMinutes: 0 });
      expect(await dayOf(person, today())).toMatchObject({ firstIn: null, punchCount: 0 });
      expect(await boardIds(admin)).not.toContain(person);
    });

    it('stops counting a rejected punch as the travel anchor', async () => {
      const person = await puncher();
      const control = await puncher();
      for (const p of [person, control]) {
        // Checked in at the gate an hour ago, then a flagged check-in 120 km away ten minutes ago.
        await punchAt(p.id, 'IN', today(), minutesAgo(60));
      }
      const far = await punchAt(person.id, 'IN', today(), minutesAgo(10), { flags: ['OUTSIDE_GEOFENCE'], position: FAR });
      await punchAt(control.id, 'IN', today(), minutesAgo(10), { flags: ['OUTSIDE_GEOFENCE'], position: FAR });
      await review(admin, far).expect(200);

      const controlOut = await punchVia(control.cookie, 'OUT');
      expect(controlOut.status, JSON.stringify(controlOut.body)).toBe(201);
      expect(bodyOf<{ punch: { flags: string[] } }>(controlOut).punch.flags).toContain('IMPOSSIBLE_TRAVEL');
      const personOut = await punchVia(person.cookie, 'OUT');
      expect(personOut.status, JSON.stringify(personOut.body)).toBe(201);
      expect(bodyOf<{ punch: { status: string; flags: string[] } }>(personOut).punch).toMatchObject({ status: 'ACCEPTED', flags: [] });
    });

    it('stops counting a rejected check-in as an open session: a check-out is refused and a new check-in is taken', async () => {
      const person = await puncher();
      const control = await puncher();
      const rejected = await punchAt(person.id, 'IN', today(), minutesAgo(60), { flags: ['LOW_ACCURACY'] });
      await punchAt(control.id, 'IN', today(), minutesAgo(60), { flags: ['LOW_ACCURACY'] });
      await review(admin, rejected).expect(200);

      expect(problemOf(await punchVia(person.cookie, 'OUT').expect(409)).type).toMatch(/not-checked-in$/);
      expect(problemOf(await punchVia(control.cookie, 'IN').expect(409)).type).toMatch(/already-checked-in$/);
      await punchVia(person.cookie, 'IN').expect(201);
      await punchVia(control.cookie, 'OUT').expect(201);
    });

    it('stops counting a rejected punch for the duplicate guard: a repeat inside the window is a new punch', async () => {
      const person = await puncher();
      const control = await puncher();
      const rejected = await punchAt(person.id, 'IN', today(), new Date(t.clock.now().getTime() - 20_000), { flags: ['LOW_ACCURACY'] });
      const kept = await punchAt(control.id, 'IN', today(), new Date(t.clock.now().getTime() - 20_000), { flags: ['LOW_ACCURACY'] });
      await review(admin, rejected).expect(200);

      const replay = bodyOf<{ punch: { id: string }; replayed: boolean }>(await punchVia(control.cookie, 'IN').expect(200));
      expect(replay).toMatchObject({ punch: { id: kept }, replayed: true });
      const fresh = await punchVia(person.cookie, 'IN');
      expect(fresh.status, JSON.stringify(fresh.body)).toBe(201);
      expect(bodyOf<{ punch: { id: string }; replayed: boolean }>(fresh)).toMatchObject({ replayed: false });
      expect(bodyOf<{ punch: { id: string } }>(fresh).punch.id).not.toBe(rejected);
    });

    it('still counts a rejected punch for the static-location check', async () => {
      const person = await puncher();
      // Four earlier punches at exactly the gate's coordinates; the latest is rejected on review.
      await punchAt(person.id, 'IN', daysAgo(2), at(daysAgo(2), 9 * 60));
      await punchAt(person.id, 'OUT', daysAgo(2), at(daysAgo(2), 18 * 60));
      await punchAt(person.id, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60));
      const out = await punchAt(person.id, 'OUT', daysAgo(1), at(daysAgo(1), 18 * 60), { flags: ['OUTSIDE_GEOFENCE'] });
      await review(admin, out).expect(200);

      const checkIn = await punchVia(person.cookie, 'IN');
      expect(checkIn.status, JSON.stringify(checkIn.body)).toBe(201);
      expect(bodyOf<{ punch: { flags: string[] } }>(checkIn).punch.flags).toContain('STATIC_LOCATION');
    });

    it('makes a day INCOMPLETE, with a review flag, when the check-in before its check-out is rejected', async () => {
      const person = await subject({ shift: true });
      const date = daysAgo(2);
      const checkIn = await punchAt(person, 'IN', date, at(date, 9 * 60), { flags: ['OUTSIDE_GEOFENCE'] });
      await punchAt(person, 'OUT', date, at(date, 18 * 60));
      await recompute(person, date);
      expect(await dayOf(person, date)).toMatchObject({ status: 'PRESENT', reviewFlags: [] });

      const result = bodyOf<{ day: DayBody & { reviewFlags: string[] } }>(await review(admin, checkIn).expect(200));
      expect(result.day).toMatchObject({ status: 'INCOMPLETE', firstIn: null, lastOut: null, workedMinutes: 0, reviewFlags: ['PUNCH_REJECTED_ON_REVIEW'] });
      expect(await dayOf(person, date)).toMatchObject({ status: 'INCOMPLETE', punchCount: 1, reviewFlags: ['PUNCH_REJECTED_ON_REVIEW'] });
      expect(await recompute(person, date)).toBe('unchanged');
    });

    it('reviews a punch on a finalized day: a rejection reopens it, recomputes it, and finalizes it again', async () => {
      const hr = await approver('HR_ADMIN');
      const person = await subject({ shift: true });
      const date = daysAgo(4);
      const flaggedIn = await punchAt(person, 'IN', date, at(date, 9 * 60), { flags: ['CLOCK_SKEW'] });
      await punchAt(person, 'IN', date, at(date, 10 * 60));
      await punchAt(person, 'OUT', date, at(date, 18 * 60));
      await recompute(person, date);
      const earlier = new Date(t.clock.now().getTime() - 3600_000);
      const final = await runInTenant(owner, tenant.id, (tx) =>
        tx.attendanceDay.update({ where: { userId_workDate: { userId: person, workDate: new Date(`${date}T00:00:00Z`) } }, data: { finalizedAt: earlier } }),
      );
      expect(final).toMatchObject({ firstIn: at(date, 9 * 60), workedMinutes: 480 });

      t.clock.advance(1000);
      const result = bodyOf<{ review: { id: string }; day: DayBody }>(await review(hr.cookie, flaggedIn).expect(200));
      expect(result.day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 10 * 60).toISOString(), workedMinutes: 420, finalizedAt: t.clock.now().toISOString() });
      const finalized = (await auditActions(owner, tenant.id, final.id)).filter((row) => row.action === 'attendance_day.finalized');
      expect(finalized).toHaveLength(1);
      expect(finalized[0]).toMatchObject({ actorType: 'SYSTEM', after: { punchReviewId: result.review.id, workedMinutes: 420 } });
      // A later recompute leaves the finalized day as it is.
      expect(await recompute(person, date)).toBe('finalized');
    });

    it('audits each review with the comment length, not its text', async () => {
      const person = await subject({ shift: true });
      const punch = await punchAt(person, 'IN', daysAgo(5), at(daysAgo(5), 9 * 60), { flags: ['LOW_ACCURACY'] });
      const marker = `Marker ${randomUUID()}`;
      const saved = bodyOf<{ review: { id: string } }>(await review(admin, punch, 'ACKNOWLEDGED', marker).expect(200));
      const rows = await auditActions(owner, tenant.id, saved.review.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: 'punch.reviewed',
        actorId: adminId,
        entityType: 'PunchReview',
        after: { punchId: punch, userId: person, reviewerId: adminId, decision: 'ACKNOWLEDGED', commentLength: marker.length },
      });
      const dump = JSON.stringify(await auditActions(owner, tenant.id), (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
      expect(dump).not.toContain(marker);
    });
  });

  describe('selfie viewing', () => {
    it('gives the person and approvers in scope a 60-second link, audits every view, and refuses peers and other managers', async () => {
      const manager = await approver('MANAGER', 'REPORTS');
      const otherManager = await approver('MANAGER', 'REPORTS');
      const hr = await approver('HR_ADMIN');
      const person = await approver('EMPLOYEE', 'SELF');
      const peer = await approver('EMPLOYEE', 'SELF');
      await placeUser(owner, tenant.id, person.id, { siteId: site, managerId: manager.id });
      await placeUser(owner, tenant.id, peer.id, { siteId: site, managerId: manager.id });
      const selfieKey = selfieKeyFor(person.id);
      const punch = await punchAt(person.id, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60), { selfieKey });
      const noSelfie = await punchAt(person.id, 'OUT', daysAgo(1), at(daysAgo(1), 18 * 60));

      for (const viewer of [manager, hr, person]) {
        const body = bodyOf<{ url: string; expiresAt: string }>(await selfie(viewer.cookie, punch).expect(200).expect('Cache-Control', 'no-store'));
        expect(body.url).toContain(encodeURIComponent(selfieKey));
        expect(body.url).toContain('expires=60');
        expect(body.expiresAt).toBe(new Date(t.clock.now().getTime() + 60_000).toISOString());
      }
      expect(problemOf(await selfie(peer.cookie, punch).expect(403)).type).toMatch(/out-of-scope$/);
      expect(problemOf(await selfie(otherManager.cookie, punch).expect(403)).type).toMatch(/out-of-scope$/);
      expect(problemOf(await selfie(manager.cookie, noSelfie).expect(404)).type).toMatch(/not-found$/);
      await selfie(manager.cookie, randomUUID()).expect(404);

      const views = (await auditActions(owner, tenant.id, punch)).filter((row) => row.action === 'punch.selfie_viewed');
      expect(views.map((row) => row.actorId)).toEqual([manager.id, hr.id, person.id]);
      for (const row of views) {
        expect(row).toMatchObject({ actorType: 'USER', entityType: 'Punch', after: { userId: person.id } });
        expect(row.createdAt).toBeInstanceOf(Date);
        expect(JSON.stringify(row.after)).not.toContain(selfieKey);
      }
    });

    it(`limits each viewer to ${VIEW_LIMITS.SELFIE} selfie views in 10 minutes, counted in the database`, async () => {
      const hr = await approver('HR_ADMIN');
      const otherHr = await approver('HR_ADMIN');
      const person = await subject();
      const punch = await punchAt(person, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60), { selfieKey: selfieKeyFor(person) });
      for (let i = 0; i < VIEW_LIMITS.SELFIE; i += 1) {
        await selfie(hr.cookie, punch).expect(200);
      }
      const refused = await selfie(hr.cookie, punch).expect(429);
      expect(problemOf(refused).type).toMatch(/view-limit-reached$/);
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
      await selfie(otherHr.cookie, punch).expect(200);
      expect((await auditActions(owner, tenant.id, punch)).filter((row) => row.actorId === hr.id)).toHaveLength(VIEW_LIMITS.SELFIE);
      t.clock.advance(10 * 60_000 + 1000);
      await selfie(hr.cookie, punch).expect(200);
    });

    it('holds the limit under concurrent views: exactly the views left succeed, and only those are counted and audited', async () => {
      const hr = await approver('HR_ADMIN');
      const person = await subject();
      const punch = await punchAt(person, 'IN', daysAgo(1), at(daysAgo(1), 9 * 60), { selfieKey: selfieKeyFor(person) });
      const left = 3;
      const concurrent = 8;
      await runInTenant(owner, tenant.id, (tx) =>
        tx.attendanceViewEvent.createMany({
          data: Array.from({ length: VIEW_LIMITS.SELFIE - left }, () => ({ tenantId: tenant.id, viewerId: hr.id, kind: 'SELFIE' as const, createdAt: minutesAgo(1) })),
        }),
      );

      // Hold back every view's insert (SHARE blocks INSERT, not the count), so all of them count before any
      // inserts: without the per-viewer lock, every one would see room left and get through.
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const lockTaken = new Promise<void>((resolve) => (locked = resolve));
      const blocker = owner.$transaction(
        async (tx) => {
          await tx.$executeRaw`LOCK TABLE attendance_view_events IN SHARE MODE`;
          locked();
          await held;
        },
        { timeout: 60_000 },
      );
      await lockTaken;
      const views = Promise.all(Array.from({ length: concurrent }, () => selfie(hr.cookie, punch)));
      try {
        // Only this test's waits: the table lock and this viewer's advisory lock, not other files' locks.
        const viewerKey = `attendance-view:${hr.id}:SELFIE`;
        const waiting = async () =>
          (
            await owner.$queryRaw<{ count: number }[]>`
              SELECT count(*)::int AS count FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
              WHERE NOT l.granted AND a.datname = current_database()
                AND ((l.locktype = 'relation' AND l.relation = 'attendance_view_events'::regclass)
                  OR (l.locktype = 'advisory' AND l.objsubid = 1 AND ((l.classid::int8 << 32) | l.objid::int8) = hashtextextended(${viewerKey}, 0)))`
          )[0].count;
        const deadline = Date.now() + 20_000;
        while ((await waiting()) < concurrent && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(await waiting()).toBe(concurrent);
      } finally {
        release();
        await blocker;
      }
      const responses = await views;

      expect(responses.filter((response) => response.status === 200)).toHaveLength(left);
      const refused = responses.filter((response) => response.status !== 200);
      expect(refused).toHaveLength(concurrent - left);
      for (const response of refused) {
        expect(problemOf(response).type).toMatch(/view-limit-reached$/);
      }
      expect(await runInTenant(owner, tenant.id, (tx) => tx.attendanceViewEvent.count({ where: { viewerId: hr.id, kind: 'SELFIE' } }))).toBe(VIEW_LIMITS.SELFIE);
      expect((await auditActions(owner, tenant.id, punch)).filter((row) => row.actorId === hr.id)).toHaveLength(left);
    });
  });

  describe('day map', () => {
    it("shows an approver in scope the punches with positions and the site's geofences, and audits views of someone else's day", async () => {
      const manager = await approver('MANAGER', 'REPORTS');
      const otherManager = await approver('MANAGER', 'REPORTS');
      const report = await subject({ managerId: manager.id });
      const date = daysAgo(1);
      const selfieKey = selfieKeyFor(report);
      const inside = await punchAt(report, 'IN', date, at(date, 9 * 60), { selfieKey });
      const outside = await punchAt(report, 'OUT', date, at(date, 18 * 60), { flags: ['OUTSIDE_GEOFENCE'], position: FAR });
      await review(admin, outside, 'ACKNOWLEDGED').expect(200);

      const map = bodyOf<{
        userId: string;
        siteId: string;
        punches: { id: string; position: { lat: number; lng: number }; accuracyM: number; flags: string[]; hasSelfie: boolean; review: { decision: string } | null }[];
        geofences: { id: string; center: { lat: number; lng: number }; radiusM: number; active: boolean }[];
      }>(await dayMap(manager.cookie, report, date).expect(200).expect('Cache-Control', 'no-store'));
      expect(map).toMatchObject({ userId: report, siteId: site });
      expect(map.punches.map((p) => p.id)).toEqual([inside, outside]);
      expect(map.punches[0]).toMatchObject({ position: GATE, accuracyM: 12, flags: [], hasSelfie: true, review: null });
      expect(map.punches[1]).toMatchObject({ position: FAR, flags: ['OUTSIDE_GEOFENCE'], review: { decision: 'ACKNOWLEDGED' } });
      expect(map.geofences).toEqual([{ id: gateFence, name: expect.any(String) as string, center: GATE, radiusM: 500, active: true }]);
      expect(JSON.stringify(map)).not.toContain(selfieKey);
      expect(keysDeep(map)).not.toContain('selfieKey');

      const audit = (await auditActions(owner, tenant.id, report)).filter((row) => row.action === 'attendance.map_viewed');
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ actorId: manager.id, entityType: 'User', after: { workDate: date, punchCount: 2 } });

      expect(problemOf(await dayMap(otherManager.cookie, report, date).expect(403)).type).toMatch(/out-of-scope$/);
      expect(problemOf(await dayMap((await approver('EMPLOYEE', 'SELF')).cookie, report, date).expect(403)).type).toMatch(/permission-denied$/);
      await dayMap(manager.cookie, report, 'yesterday').expect(400);

      // An admin's own map is not audited, but still counts toward their limit.
      await dayMap(admin, adminId, date).expect(200);
      expect((await auditActions(owner, tenant.id, adminId)).filter((row) => row.action === 'attendance.map_viewed')).toEqual([]);
      expect(await runInTenant(owner, tenant.id, (tx) => tx.attendanceViewEvent.count({ where: { viewerId: adminId, kind: 'MAP' } }))).toBeGreaterThan(0);
    });

    it(`limits each viewer to ${VIEW_LIMITS.MAP} map views in 10 minutes`, async () => {
      const hr = await approver('HR_ADMIN');
      const person = await subject();
      for (let i = 0; i < VIEW_LIMITS.MAP; i += 1) {
        await dayMap(hr.cookie, person, daysAgo(1)).expect(200);
      }
      expect(problemOf(await dayMap(hr.cookie, person, daysAgo(1)).expect(429)).type).toMatch(/view-limit-reached$/);
      t.clock.advance(10 * 60_000 + 1000);
      await dayMap(hr.cookie, person, daysAgo(1)).expect(200);
    });
  });

  describe('my schedule', () => {
    it('shows a flexible finish anchored to the first punch with the original target', async () => {
      const id = await createShiftViaApi(t.server, admin, { flexWindowMinutes: 0, workingDays: ALL_WEEK });
      const employee = await puncher(id);
      await punchAt(employee.id, 'IN', today(), at(today(), 10 * 60));
      await recompute(employee.id, today());
      const response = await apiGet(t.server, '/attendance/me/schedule').set('Cookie', employee.cookie).expect(200);
      expect(bodyOf<unknown>(response)).toMatchObject({
        shift: { flexWindowMinutes: 0 },
        flexible: { requiredMinutes: 480, expectedOut: at(today(), 19 * 60).toISOString() },
      });
    });

    it("returns only the signed-in employee's shift for the current site-local work date", async () => {
      const employee = await puncher();
      await punchAt(employee.id, 'IN', today(), at(today(), 9 * 60));
      await recompute(employee.id, today());
      const response = await apiGet(t.server, '/attendance/me/schedule')
        .set('Cookie', employee.cookie)
        .expect(200)
        .expect('Cache-Control', 'no-store');
      const schedule = bodyOf<{
        workDate: string;
        timezone: string;
        shift: { id: string; name: string; startTime: string; endTime: string; breakMinutes: number; graceMinutes: number; workingDays: string[] } | null;
        day: { status: string; firstIn: string | null; lastOut: string | null; workedMinutes: number } | null;
        punches: { type: string; status: string; flags: string[]; occurredAt: string }[];
      }>(response);
      expect(schedule.workDate).toBe(today());
      expect(schedule.timezone).toBe(TZ);
      expect(schedule.shift).toMatchObject({ startTime: '09:00', endTime: '18:00', breakMinutes: 60, workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] });
      expect(schedule.day).toMatchObject({ status: 'INCOMPLETE', firstIn: at(today(), 9 * 60).toISOString(), lastOut: null });
      expect(schedule.punches).toMatchObject([{ type: 'IN', status: 'ACCEPTED', flags: [], occurredAt: at(today(), 9 * 60).toISOString() }]);
      expect(Object.keys(schedule).sort()).toEqual(['day', 'punches', 'shift', 'timezone', 'workDate']);

      const unassigned = await approver('EMPLOYEE', 'SELF');
      expect(bodyOf<{ shift: object | null }>(await apiGet(t.server, '/attendance/me/schedule').set('Cookie', unassigned.cookie).expect(200)).shift).toBeNull();
    });
  });

  it('keeps every route inside the tenant', async () => {
    const other = await seedTenant(owner);
    const otherAdmin = await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN');
    const otherSite = await createUnit(t.server, otherAdmin.cookie, 'sites', {});
    const otherShift = await createShiftViaApi(t.server, otherAdmin.cookie);
    await apiPost(t.server, '/shift-assignments').set('Cookie', otherAdmin.cookie).send({ userId: otherAdmin.user.id, shiftId: otherShift, effectiveFrom: daysAgo(40) }).expect(201);
    const ownSchedule = bodyOf<{ shift: { id: string } | null }>(await apiGet(t.server, '/attendance/me/schedule').set('Cookie', admin).expect(200));
    const otherSchedule = bodyOf<{ shift: { id: string } | null }>(await apiGet(t.server, '/attendance/me/schedule').set('Cookie', otherAdmin.cookie).expect(200));
    expect(ownSchedule.shift?.id).not.toBe(otherShift);
    expect(otherSchedule.shift?.id).toBe(otherShift);
    const person = await subject();
    const punch = await punchAt(person, 'IN', today(), minutesAgo(30), { flags: ['LOW_ACCURACY'], selfieKey: selfieKeyFor(person) });
    await storeDay(person, daysAgo(1));
    const outsider = await subject({ forTenant: other, siteId: otherSite });
    const outsiderPunch = await punchAt(outsider, 'IN', today(), minutesAgo(30), { flags: ['LOW_ACCURACY'], siteId: otherSite, forTenant: other });
    await storeDay(outsider, daysAgo(1), 'PRESENT', other);

    const b = otherAdmin.cookie;
    expect(await boardIds(b)).toEqual([outsider]);
    expect((await register(b, `from=${daysAgo(1)}&to=${daysAgo(1)}`)).map((entry) => entry.user.id)).toEqual([outsider]);
    await apiGet(t.server, `/attendance/register?from=${daysAgo(1)}&to=${daysAgo(1)}&userId=${person}`).set('Cookie', b).expect(404);
    expect(await queueIds(b)).toEqual([outsiderPunch]);
    await review(b, punch).expect(404);
    await selfie(b, punch).expect(404);
    await dayMap(b, person, today()).expect(404);

    expect(await boardIds(admin)).not.toContain(outsider);
    expect((await register(admin, `from=${daysAgo(1)}&to=${daysAgo(1)}`)).map((entry) => entry.user.id)).not.toContain(outsider);
    expect(await queueIds(admin)).not.toContain(outsiderPunch);
    await review(admin, outsiderPunch).expect(404);
    await selfie(admin, outsiderPunch).expect(404);
    await dayMap(admin, outsider, today()).expect(404);

    expect(await runInTenant(owner, tenant.id, (tx) => tx.punchReview.count({ where: { punchId: { in: [punch, outsiderPunch] } } }))).toBe(0);
    expect((await auditActions(owner, tenant.id, punch)).map((row) => row.action)).toEqual([]);
  });

  // Last in the file: these move the clock past local midnight, which the tests above do not expect.
  describe('live board after local midnight', () => {
    it('keeps a night shift checked in past midnight, drops check-ins whose day has closed, and agrees with the punch endpoint', async () => {
      const nightShift = await createShiftViaApi(t.server, admin, { startTime: '22:00', endTime: '06:00', breakMinutes: 30, workingDays: ALL_WEEK });
      const night = await puncher(nightShift);
      const day = await puncher();
      const noShift = await subject();
      const date = today();
      t.clock.advance(zonedInstant(addDays(date, 1), 60, TZ).getTime() - t.clock.now().getTime());
      expect(today()).toBe(addDays(date, 1));
      await punchAt(night.id, 'IN', date, at(date, 22 * 60 + 5));
      await punchAt(day.id, 'IN', date, at(date, 9 * 60));
      await punchAt(noShift, 'IN', date, at(date, 23 * 60));
      // The stored day keeps the shift timing it was computed with, which is what the board closes it by.
      await recompute(night.id, date);

      const seen = await board(admin);
      // Open until the shift ends at 06:00 plus the 180-minute buffer.
      expect(seen.find((entry) => entry.userId === night.id)).toMatchObject({ lastPunchAt: at(date, 22 * 60 + 5).toISOString() });
      // The day shift's date and the shift-less date closed at midnight.
      expect(seen.map((entry) => entry.userId)).not.toContain(day.id);
      expect(seen.map((entry) => entry.userId)).not.toContain(noShift);

      expect(problemOf(await punchVia(night.cookie, 'IN').expect(409)).type).toMatch(/already-checked-in$/);
      expect(problemOf(await punchVia(day.cookie, 'OUT').expect(409)).type).toMatch(/not-checked-in$/);
      const nightOut = bodyOf<{ punch: { workDate: string } }>(await punchVia(night.cookie, 'OUT').expect(201));
      expect(nightOut.punch.workDate).toBe(date);
      expect(await boardIds(admin)).not.toContain(night.id);
    });

    it('drops a night shift check-in once its shift end and buffer have passed', async () => {
      const nightShift = await createShiftViaApi(t.server, admin, { startTime: '20:00', endTime: '02:00', breakMinutes: 0, workingDays: ALL_WEEK });
      const night = await puncher(nightShift);
      const date = addDays(today(), -1);
      await punchAt(night.id, 'IN', date, at(date, 20 * 60));
      // Now 01:00 the next day: open until 02:00 plus 180 minutes, so 05:00.
      expect(await boardIds(admin)).toContain(night.id);
      t.clock.advance(4 * 3600_000);
      expect(await boardIds(admin)).not.toContain(night.id);
      await punchVia(night.cookie, 'IN').expect(201);
    });

    it('treats a night-shift check-out after local midnight as the check-out of the previous date, and the day as PRESENT', async () => {
      const nightShift = await createShiftViaApi(t.server, admin, { startTime: '22:00', endTime: '06:00', breakMinutes: 30, workingDays: ALL_WEEK });
      const night = await puncher(nightShift);
      const date = addDays(today(), -1);
      // Now 05:00 local: checked in at 21:30 on the previous calendar date, so 7.5 hours less the break.
      await punchAt(night.id, 'IN', date, at(date, 21 * 60 + 30));
      const out = bodyOf<{ punch: { workDate: string }; day: DayBody & { workDate: string; reviewFlags: string[] } }>(await punchVia(night.cookie, 'OUT').expect(201));
      expect(out.punch.workDate).toBe(date);
      expect(out.day).toMatchObject({ workDate: date, status: 'PRESENT', firstIn: at(date, 21 * 60 + 30).toISOString(), lastOut: t.clock.now().toISOString(), workedMinutes: 420, reviewFlags: [] });

      await recompute(night.id, date);
      expect(await dayOf(night.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 420, punchCount: 2, reviewFlags: [] });
      // Nothing is left on the calendar date of the check-out.
      expect(await recompute(night.id, today())).toBe('not-recorded');
      expect(await dayOf(night.id, today())).toBeNull();
    });
  });
});
