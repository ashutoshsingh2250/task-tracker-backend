import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AttendanceDayService } from '../../src/attendance/attendance-day.service.js';
import { PunchRepository } from '../../src/attendance/punch.repository.js';
import { addDays, localDate, zonedInstant } from '../../src/common/timezone.js';
import type { PrismaClient, RoleScope } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { systemRoleId } from '../support/rbac-fixtures.js';
import { RateLimitUnavailableError, RedisThrottlerStorage } from '../../src/rate-limit/redis-throttler-storage.js';
import type { SystemRoleKey } from '../../src/rbac/system-roles.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit } from '../support/org-fixtures.js';
import { placeUser, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

const TZ = 'Asia/Kolkata';
const ALL_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const REASON = 'Phone battery died at the gate';
const GATE = { lat: 18.5204, lng: 73.8567 };
const BASE = '/attendance/regularization-requests';

interface RequestBody {
  id: string;
  userId: string;
  workDate: string;
  correctionType: string;
  proposedIn: string;
  proposedOut: string;
  reason: string;
  status: string;
  reviewerId: string | null;
  reviewedAt: string | null;
  reviewComment: string | null;
}

interface DayBody {
  workDate: string;
  status: string;
  firstIn: string | null;
  workedMinutes: number;
  lateMinutes: number;
  finalizedAt: string | null;
}

interface PendingBody extends RequestBody {
  requester: { id: string; name: string };
  punches: Record<string, unknown>[];
  day: DayBody | null;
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
 * Regularization requests and their approval (deliverable 8d). Dates are relative to the fake clock's today
 * in the site timezone; each test uses its own people, so the 5-a-day request limit never carries over.
 * Each person is a password hash and a sign-in, so a test with several takes seconds.
 */
describe('Regularization requests', { timeout: 20_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminEmail: string;
  let site: string;
  let dayShift: string;
  let nightShift: string;
  let days: AttendanceDayService;

  const today = () => localDate(t.clock.now(), TZ);
  const daysAgo = (n: number) => addDays(today(), -n);
  const at = (date: string, minute: number) => zonedInstant(date, minute, TZ).toISOString();
  /** Moves the clock forward (less than a day) to the next time it is `minute` past local midnight. */
  const advanceToLocalMinute = (minute: number) => {
    const now = t.clock.now();
    let target = zonedInstant(localDate(now, TZ), minute, TZ);
    if (target <= now) {
      target = zonedInstant(addDays(localDate(now, TZ), 1), minute, TZ);
    }
    t.clock.advance(target.getTime() - now.getTime());
  };
  const body = (date: string, overrides: Record<string, unknown> = {}) => ({
    workDate: date,
    correctionType: 'MISSED_BOTH',
    proposedIn: at(date, 9 * 60),
    proposedOut: at(date, 18 * 60),
    reason: REASON,
    ...overrides,
  });

  /** A signed-in user placed at the site, active and on a shift (day shift by default) from 40 days ago. */
  async function person(
    options: {
      role?: SystemRoleKey;
      scope?: RoleScope;
      scopeId?: string | null;
      managerId?: string | null;
      siteId?: string;
      shiftId?: string | null;
      activeFrom?: string;
      forTenant?: typeof tenant;
      cookie?: string;
    } = {},
  ) {
    const forTenant = options.forTenant ?? tenant;
    const signedIn = await seedSignedInUser(owner, t.server, forTenant, options.role ?? 'EMPLOYEE', options.scope ?? 'TENANT', options.scopeId ?? null);
    const id = signedIn.user.id;
    await placeUser(owner, forTenant.id, id, { siteId: options.siteId ?? site, managerId: options.managerId ?? null });
    await runInTenant(owner, forTenant.id, async (tx) => {
      await tx.$executeRaw`DELETE FROM user_active_periods WHERE "userId" = ${id}::uuid`;
      await tx.userActivePeriod.create({ data: { tenantId: forTenant.id, userId: id, startedAt: zonedInstant(options.activeFrom ?? daysAgo(40), 9 * 60, TZ) } });
      await tx.user.update({ where: { id }, data: { consentAt: new Date(), consentVersion: '2026-12-01' } });
    });
    if (options.shiftId !== null) {
      await apiPost(t.server, '/shift-assignments')
        .set('Cookie', options.cookie ?? admin)
        .send({ userId: id, shiftId: options.shiftId ?? dayShift, effectiveFrom: daysAgo(40) })
        .expect(201);
      // The assignment's recompute request covers 40 days; tests that drain should only work through their own.
      await runInTenant(owner, forTenant.id, (tx) => tx.attendanceRecomputeRequest.deleteMany({ where: { userId: id } }));
    }
    return { id, cookie: signedIn.cookie };
  }

  const create = (cookie: string, payload: Record<string, unknown>) => apiPost(t.server, BASE).set('Cookie', cookie).send(payload);
  const decide = (cookie: string, id: string, decision: 'approve' | 'reject' | 'cancel', payload: Record<string, unknown> = {}) =>
    apiPost(t.server, `${BASE}/${id}/${decision}`).set('Cookie', cookie).send(payload);
  const reject = (cookie: string, id: string) => decide(cookie, id, 'reject', { comment: 'Gate log shows otherwise' });
  /** Every page: the tenant collects open requests from every test. */
  async function pending(cookie: string): Promise<PendingBody[]> {
    const items: PendingBody[] = [];
    let cursor: string | null = null;
    do {
      const path: string = `${BASE}/pending?limit=100${cursor ? `&cursor=${cursor}` : ''}`;
      const page: { items: PendingBody[]; nextCursor: string | null } = bodyOf(await apiGet(t.server, path).set('Cookie', cookie).expect(200));
      items.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor);
    return items;
  }
  const pendingIds = async (cookie: string) => (await pending(cookie)).map((item) => item.id);

  async function requestFor(cookie: string, payload: Record<string, unknown>): Promise<RequestBody> {
    const response = await create(cookie, payload);
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return bodyOf<RequestBody>(response);
  }

  async function punchAt(
    userId: string,
    type: 'IN' | 'OUT',
    workDate: string,
    minute: number,
    options: { serverTime?: Date; siteId?: string; selfieKey?: string; deviceId?: string } = {},
  ) {
    const serverTime = options.serverTime ?? zonedInstant(workDate, minute, TZ);
    await runInTenant(owner, tenant.id, (tx) =>
      tx.punch.create({
        data: {
          tenantId: tenant.id,
          userId,
          type,
          serverTime,
          ...GATE,
          accuracyM: 10,
          withinGeofence: true,
          status: 'ACCEPTED',
          flags: [],
          source: 'WEB',
          idempotencyKey: randomUUID(),
          siteId: options.siteId ?? site,
          workDate: new Date(`${workDate}T00:00:00Z`),
          selfieKey: options.selfieKey ?? null,
          deviceId: options.deviceId ?? null,
        },
      }),
    );
  }

  const dayOf = (userId: string, workDate: string, forTenant = tenant) =>
    runInTenant(owner, forTenant.id, (tx) => tx.attendanceDay.findUnique({ where: { userId_workDate: { userId, workDate: new Date(`${workDate}T00:00:00Z`) } } }));
  const punchesOf = (userId: string) => runInTenant(owner, tenant.id, (tx) => tx.punch.findMany({ where: { userId }, orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }] }));
  const recompute = (userId: string, workDate: string) => days.recompute({ tenantId: tenant.id, userId, workDate });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    days = t.app.get(AttendanceDayService);
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    admin = signedIn.cookie;
    site = await createUnit(t.server, admin, 'sites', {});
    await createGeofenceViaApi(t.server, admin, site);
    dayShift = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60, workingDays: ALL_WEEK });
    nightShift = await createShiftViaApi(t.server, admin, { startTime: '22:00', endTime: '06:00', breakMinutes: 30, workingDays: ALL_WEEK });
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
    t.recompute.failure = null;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('making a request', () => {
    it('notifies only approvers whose attendance scope covers the regularization requester', async () => {
      const requester = await person();
      const manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
      await placeUser(owner, tenant.id, requester.id, { siteId: site, managerId: manager.user.id });
      const unrelatedManager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
      const adminRoleId = await systemRoleId(owner, tenant.id, 'TENANT_ADMIN');
      const adminAssignment = await runInTenant(owner, tenant.id, (tx) => tx.roleAssignment.findFirstOrThrow({ where: { roleId: adminRoleId } }));
      const request = await requestFor(requester.cookie, body(daysAgo(2)));
      const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { type: 'regularization_pending', payload: { path: ['requestId'], equals: request.id } } }));
      expect(rows.map((row) => [row.userId, row.channel])).toEqual(expect.arrayContaining([[manager.user.id, 'EMAIL'], [manager.user.id, 'IN_APP'], [adminAssignment.userId, 'EMAIL'], [adminAssignment.userId, 'IN_APP']]));
      expect(rows.some((row) => row.userId === unrelatedManager.user.id)).toBe(false);
      expect(rows.some((row) => row.userId === requester.id)).toBe(false);
      expect(rows.every((row) => row.payload && typeof row.payload === 'object' && (row.payload as Record<string, unknown>).workDate === request.workDate)).toBe(true);
    });

    it('accepts an own date at the edge of the window, and refuses one day older and a future date', async () => {
      const e = await person();
      expect(problemOf(await create(e.cookie, body(daysAgo(8))).expect(422))).toMatchObject({ status: 422, windowDays: 7 });
      expect(problemOf(await create(e.cookie, body(daysAgo(8))).expect(422)).type).toMatch(/regularization-window-closed$/);
      expect(problemOf(await create(e.cookie, body(addDays(today(), 1))).expect(422)).type).toMatch(/regularization-date-in-future$/);

      const request = await requestFor(e.cookie, body(daysAgo(7)));
      expect(request).toMatchObject({
        userId: e.id,
        workDate: daysAgo(7),
        correctionType: 'MISSED_BOTH',
        proposedIn: at(daysAgo(7), 540),
        proposedOut: at(daysAgo(7), 1080),
        reason: REASON,
        status: 'PENDING',
        reviewerId: null,
        reviewComment: null,
      });
      const audit = (await auditActions(owner, tenant.id, request.id)).map((row) => row.action);
      expect(audit).toEqual(['regularization_request.created']);
    });

    it("refuses another user's date, and a date without a shift assignment or an active period", async () => {
      const e = await person();
      const other = await person();
      await create(e.cookie, { ...body(daysAgo(2)), userId: other.id }).expect(400);

      const unassigned = await person({ shiftId: null });
      expect(problemOf(await create(unassigned.cookie, body(daysAgo(2))).expect(422)).type).toMatch(/no-shift-assignment$/);

      const joinedYesterday = await person({ activeFrom: daysAgo(1) });
      expect(problemOf(await create(joinedYesterday.cookie, body(daysAgo(3))).expect(422)).type).toMatch(/not-active-on-date$/);
      await requestFor(joinedYesterday.cookie, body(daysAgo(1), { proposedIn: at(daysAgo(1), 600), proposedOut: at(daysAgo(1), 1080) }));
    });

    it('refuses times off the work date, out not after in, a short reason, and a type that does not fit the punches', async () => {
      const e = await person();
      const date = daysAgo(2);
      const times = (proposedIn: string, proposedOut: string) => create(e.cookie, body(date, { proposedIn, proposedOut }));
      expect(problemOf(await times(at(daysAgo(3), 23 * 60), at(date, 600)).expect(422)).type).toMatch(/regularization-times-invalid$/);
      await times(at(date, 22 * 60), at(daysAgo(1), 60)).expect(422);
      await times(at(date, 18 * 60), at(date, 9 * 60)).expect(422);
      await create(e.cookie, body(date, { reason: 'Too short' })).expect(400);
      await create(e.cookie, body(date, { reason: ' '.repeat(20) })).expect(400);
      await create(e.cookie, body(date, { reason: 'x'.repeat(501) })).expect(400);
      await create(e.cookie, body(date, { correctionType: 'LATE' })).expect(400);
      expect(problemOf(await create(e.cookie, body(date, { correctionType: 'MISSED_OUT' })).expect(422)).type).toMatch(/correction-type-mismatch$/);
      await punchAt(e.id, 'IN', date, 600);
      await create(e.cookie, body(date, { correctionType: 'MISSED_BOTH' })).expect(422);
      await requestFor(e.cookie, body(date, { correctionType: 'MISSED_OUT' }));
    });

    it('accepts an overnight shift into the next morning, up to the shift end', async () => {
      const night = await person({ shiftId: nightShift });
      await requestFor(night.cookie, body(daysAgo(3), { proposedIn: at(daysAgo(3), 22 * 60), proposedOut: at(daysAgo(2), 6 * 60) }));
      await create(night.cookie, body(daysAgo(4), { proposedIn: at(daysAgo(4), 22 * 60), proposedOut: at(daysAgo(3), 7 * 60) })).expect(422);
    });

    it('allows one open request per date, again after cancelling; only the requester cancels, only while pending', async () => {
      const e = await person();
      const other = await person();
      const date = daysAgo(2);
      const first = await requestFor(e.cookie, body(date));
      expect(problemOf(await create(e.cookie, body(date)).expect(409)).type).toMatch(/regularization-request-open$/);

      await decide(other.cookie, first.id, 'cancel').expect(404);
      await decide(admin, first.id, 'cancel').expect(404);
      expect(bodyOf<{ request: RequestBody }>(await decide(e.cookie, first.id, 'cancel').expect(200)).request.status).toBe('CANCELLED');
      expect(problemOf(await decide(e.cookie, first.id, 'cancel').expect(409)).type).toMatch(/regularization-request-closed$/);
      t.clock.advance(1000);
      const second = await requestFor(e.cookie, body(date));

      const mine = bodyOf<{ items: RequestBody[] }>(await apiGet(t.server, `${BASE}/mine`).set('Cookie', e.cookie).expect(200)).items;
      expect(mine.map((r) => [r.id, r.status])).toEqual([
        [second.id, 'PENDING'],
        [first.id, 'CANCELLED'],
      ]);
      const cancelled = bodyOf<{ items: RequestBody[] }>(await apiGet(t.server, `${BASE}/mine?status=CANCELLED`).set('Cookie', e.cookie).expect(200)).items;
      expect(cancelled.map((r) => r.id)).toEqual([first.id]);
      const page = bodyOf<{ items: RequestBody[]; nextCursor: string }>(await apiGet(t.server, `${BASE}/mine?limit=1`).set('Cookie', e.cookie).expect(200));
      const next = bodyOf<{ items: RequestBody[]; nextCursor: string | null }>(
        await apiGet(t.server, `${BASE}/mine?limit=1&cursor=${page.nextCursor}`).set('Cookie', e.cookie).expect(200),
      );
      expect([...page.items, ...next.items].map((r) => r.id)).toEqual([second.id, first.id]);
      expect(next.nextCursor).toBeNull();
      expect((await auditActions(owner, tenant.id, first.id)).map((row) => row.action)).toEqual(['regularization_request.created', 'regularization_request.cancelled']);
    });

    it('allows at most 31 open requests per user', async () => {
      const e = await person();
      await runInTenant(owner, tenant.id, (tx) =>
        tx.regularizationRequest.createMany({
          data: Array.from({ length: 31 }, (_, i) => ({
            tenantId: tenant.id,
            userId: e.id,
            workDate: new Date(`${addDays(today(), -100 - i)}T00:00:00Z`),
            correctionType: 'MISSED_BOTH' as const,
            proposedIn: zonedInstant(addDays(today(), -100 - i), 540, TZ),
            proposedOut: zonedInstant(addDays(today(), -100 - i), 1080, TZ),
            reason: REASON,
          })),
        }),
      );
      expect(problemOf(await create(e.cookie, body(daysAgo(1))).expect(409))).toMatchObject({ limit: 31 });
    });

    it('allows 5 new requests per user per local day, counted in the database: cancelled ones count, refused ones do not', async () => {
      const e = await person();
      await create(e.cookie, body(daysAgo(9))).expect(422);
      const first = await requestFor(e.cookie, body(daysAgo(1)));
      await decide(e.cookie, first.id, 'cancel').expect(200);
      for (let n = 2; n <= 5; n += 1) {
        await requestFor(e.cookie, body(daysAgo(n)));
      }
      const refused = await create(e.cookie, body(daysAgo(6))).expect(429);
      expect(problemOf(refused)).toMatchObject({ limit: 5 });
      expect(problemOf(refused).type).toMatch(/regularization-daily-limit$/);
      const midnight = zonedInstant(addDays(today(), 1), 0, TZ).getTime();
      expect(Number(refused.headers['retry-after'])).toBe(Math.ceil((midnight - t.clock.now().getTime()) / 1000));

      t.clock.advance(midnight - t.clock.now().getTime());
      await requestFor(e.cookie, body(daysAgo(7)));
    });

    it('creates, cancels, and decides requests while Redis is down', async () => {
      const e = await person();
      const storage = vi.spyOn(RedisThrottlerStorage.prototype, 'increment').mockRejectedValue(new RateLimitUnavailableError());
      t.recompute.failure = new Error('Redis is down');
      try {
        const cancelled = await requestFor(e.cookie, body(daysAgo(1)));
        expect(bodyOf<{ request: RequestBody }>(await decide(e.cookie, cancelled.id, 'cancel').expect(200)).request.status).toBe('CANCELLED');
        const approved = await requestFor(e.cookie, body(daysAgo(2)));
        expect(bodyOf<{ day: DayBody }>(await decide(admin, approved.id, 'approve').expect(200)).day.status).toBe('PRESENT');
        const rejected = await requestFor(e.cookie, body(daysAgo(3)));
        await reject(admin, rejected.id).expect(200);
        expect(storage).toHaveBeenCalled();
      } finally {
        storage.mockRestore();
      }
    });
  });

  describe('the day while a request is open', () => {
    it('shows REGULARIZATION_PENDING with the minutes still stored, is not finalized, and returns to its status on cancel', async () => {
      const policySite = await createUnit(t.server, admin, 'sites', {});
      const e = await person({ siteId: policySite });
      const date = daysAgo(3);
      await punchAt(e.id, 'IN', date, 9 * 60, { siteId: policySite });
      await punchAt(e.id, 'OUT', date, 18 * 60, { siteId: policySite });
      await recompute(e.id, date);
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });

      const request = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 570) }));
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'REGULARIZATION_PENDING', workedMinutes: 480, finalizedAt: null });

      // The window is checked when the request is made; a shorter one now makes the day due for finalization.
      await apiPatch(t.server, `/sites/${policySite}/attendance-policy`).set('Cookie', admin).send({ regularizationWindowDays: 1 }).expect(200);
      expect(await days.finalize(tenant.id, e.id, date)).toBe(false);
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'REGULARIZATION_PENDING', finalizedAt: null });

      const cancelled = bodyOf<{ day: DayBody }>(await decide(e.cookie, request.id, 'cancel').expect(200));
      expect(cancelled.day).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
      expect(await days.finalize(tenant.id, e.id, date)).toBe(true);
    });

    it('stores no pending row for a day the rules would not record yet, so closing the request leaves nothing behind', async () => {
      advanceToLocalMinute(20 * 60);
      const e = await person();
      const request = await requestFor(e.cookie, body(today()));
      expect(await dayOf(e.id, today())).toBeNull();
      expect(bodyOf<{ day: DayBody | null }>(await decide(e.cookie, request.id, 'cancel').expect(200)).day).toBeNull();
      expect(await dayOf(e.id, today())).toBeNull();
    });

    it('rejecting needs a comment of 3 or more characters and restores the computed status in the same transaction', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const date = daysAgo(2);
      await punchAt(e.id, 'IN', date, 9 * 60);
      await punchAt(e.id, 'OUT', date, 18 * 60);
      await recompute(e.id, date);
      const request = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedOut: at(date, 19 * 60) }));

      await decide(manager.cookie, request.id, 'reject').expect(400);
      await decide(manager.cookie, request.id, 'reject', { comment: ' no ' }).expect(400);
      const rejected = bodyOf<{ request: RequestBody; day: DayBody }>(await decide(manager.cookie, request.id, 'reject', { comment: 'Gate log shows 18:00' }).expect(200));
      expect(rejected.request).toMatchObject({ status: 'REJECTED', reviewerId: manager.id, reviewComment: 'Gate log shows 18:00' });
      expect(rejected.day).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
      expect((await punchesOf(e.id)).every((p) => p.source === 'WEB')).toBe(true);
      expect((await auditActions(owner, tenant.id, request.id)).map((row) => row.action)).toEqual(['regularization_request.created', 'regularization_request.rejected']);
      await decide(manager.cookie, request.id, 'approve').expect(409);
    });
  });

  describe('approval', () => {
    it('creates the IN and OUT punches, keeps the originals, and recomputes the day', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const date = daysAgo(2);
      await punchAt(e.id, 'IN', date, 11 * 60);
      await recompute(e.id, date);
      expect((await dayOf(e.id, date))?.status).toBe('INCOMPLETE');
      const request = await requestFor(e.cookie, body(date, { correctionType: 'MISSED_OUT' }));

      const [item] = (await pending(manager.cookie)).filter((p) => p.id === request.id);
      expect(item).toMatchObject({ requester: { id: e.id }, day: { status: 'REGULARIZATION_PENDING' } });
      expect(item.punches).toHaveLength(1);
      expect(Object.keys(item.punches[0]).sort()).toEqual(['flags', 'id', 'occurredAt', 'regularizationRequestId', 'rejectionReason', 'serverTime', 'source', 'status', 'type']);

      const approved = bodyOf<{ request: RequestBody; day: DayBody }>(await decide(manager.cookie, request.id, 'approve', { comment: 'Checked the gate log' }).expect(200));
      expect(approved.request).toMatchObject({ status: 'APPROVED', reviewerId: manager.id, reviewComment: 'Checked the gate log' });
      expect(approved.day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 540), workedMinutes: 480, lateMinutes: 0, finalizedAt: null });

      const punches = await punchesOf(e.id);
      expect(punches.map((p) => [p.type, p.source, p.occurredAt.toISOString()])).toEqual([
        ['IN', 'REGULARIZATION', at(date, 540)],
        ['IN', 'WEB', at(date, 660)],
        ['OUT', 'REGULARIZATION', at(date, 1080)],
      ]);
      for (const punch of punches.filter((p) => p.source === 'REGULARIZATION')) {
        expect(punch).toMatchObject({ lat: null, lng: null, withinGeofence: null, status: 'ACCEPTED', regularizationRequestId: request.id, siteId: site });
        expect(punch.serverTime.getTime()).toBe(t.clock.now().getTime());
      }
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', punchCount: 3 });
      const stale = await runInTenant(owner, tenant.id, (tx) => t.app.get(PunchRepository).staleDays(tx, today()));
      expect(stale.filter((day) => day.userId === e.id)).toEqual([]);

      const entities = new Set([request.id, ...punches.map((p) => p.id)]);
      const actions = (await auditActions(owner, tenant.id)).filter((row) => row.entityId !== null && entities.has(row.entityId));
      expect(actions.map((row) => row.action)).toEqual(['regularization_request.created', 'regularization_request.approved', 'punch.created', 'punch.created']);
      expect(actions[1]).toMatchObject({ actorId: manager.id, before: { status: 'PENDING' }, after: { status: 'APPROVED' } });
      expect(await pendingIds(manager.cookie)).not.toContain(request.id);
      await decide(manager.cookie, request.id, 'approve').expect(409);
    });

    it('recomputes the day in the approval transaction, so Redis being down changes nothing', async () => {
      const e = await person();
      const date = daysAgo(3);
      const request = await requestFor(e.cookie, body(date));
      t.recompute.failure = new Error('Redis is down');
      const approved = bodyOf<{ day: DayBody }>(await decide(admin, request.id, 'approve').expect(200));
      expect(approved.day).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 480 });
    });

    it('applies to a finalized day and finalizes it again; reject and cancel leave a finalized day as it is', async () => {
      const hr = await person({ role: 'HR_ADMIN' });
      const e = await person();
      const date = daysAgo(4);
      await punchAt(e.id, 'IN', date, 10 * 60);
      await punchAt(e.id, 'OUT', date, 18 * 60);
      await recompute(e.id, date);
      const earlier = new Date(t.clock.now().getTime() - 3600_000);
      const final = await runInTenant(owner, tenant.id, (tx) =>
        tx.attendanceDay.update({ where: { userId_workDate: { userId: e.id, workDate: new Date(`${date}T00:00:00Z`) } }, data: { finalizedAt: earlier } }),
      );

      const request = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES' }));
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', workedMinutes: 420, finalizedAt: earlier });
      t.clock.advance(1000);
      const approved = bodyOf<{ day: DayBody }>(await decide(hr.cookie, request.id, 'approve').expect(200));
      expect(approved.day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 540), workedMinutes: 480, finalizedAt: t.clock.now().toISOString() });
      const finalized = (await auditActions(owner, tenant.id, final.id)).filter((row) => row.action === 'attendance_day.finalized');
      expect(finalized).toHaveLength(1);
      expect(finalized[0]).toMatchObject({ actorType: 'SYSTEM', after: { regularizationRequestId: request.id, workedMinutes: 480 } });

      const other = daysAgo(5);
      await punchAt(e.id, 'IN', other, 10 * 60);
      await punchAt(e.id, 'OUT', other, 18 * 60);
      await recompute(e.id, other);
      await runInTenant(owner, tenant.id, (tx) =>
        tx.attendanceDay.update({ where: { userId_workDate: { userId: e.id, workDate: new Date(`${other}T00:00:00Z`) } }, data: { finalizedAt: earlier } }),
      );
      const rejected = await requestFor(e.cookie, body(other, { correctionType: 'WRONG_TIMES' }));
      expect(bodyOf<{ day: DayBody }>(await reject(hr.cookie, rejected.id).expect(200)).day).toMatchObject({ status: 'PRESENT', finalizedAt: earlier.toISOString() });
      expect(await dayOf(e.id, other)).toMatchObject({ status: 'PRESENT', workedMinutes: 420, finalizedAt: earlier });
    });

    it('keeps regularization punches out of the punch checks', async () => {
      const e = await person();
      await punchAt(e.id, 'IN', today(), 0, { serverTime: new Date(t.clock.now().getTime() - 1000) });
      const request = await requestFor(e.cookie, body(daysAgo(2)));
      await decide(admin, request.id, 'approve').expect(200);
      t.clock.advance(1000);
      // Counted, the approved OUT just now would be the last punch: this OUT would be refused, and a repeat IN a duplicate.
      const out = await apiPost(t.server, '/attendance/punch')
        .set('Cookie', e.cookie)
        .set('Idempotency-Key', randomUUID())
        .send({ type: 'OUT', ...GATE, accuracyM: 10, clientTime: t.clock.now().toISOString() });
      expect(out.status, JSON.stringify(out.body)).toBe(201);
      expect(bodyOf<{ punch: { status: string; flags: string[]; workDate: string } }>(out).punch).toMatchObject({ status: 'ACCEPTED', flags: [], workDate: today() });
    });

    it('checks again at approval that the requester is active on the date and has a shift on it', async () => {
      advanceToLocalMinute(20 * 60);
      const e = await person();
      const forToday = await requestFor(e.cookie, body(today()));
      const earlier = await requestFor(e.cookie, body(daysAgo(2)));
      await apiPost(t.server, `/users/${e.id}/deactivate`).set('Cookie', admin).send({}).expect(200);

      // Deactivation ends the active period today: today no longer counts, earlier dates still do.
      const refused = problemOf(await decide(admin, forToday.id, 'approve').expect(409));
      expect(refused).toMatchObject({ reason: 'not-active-on-date' });
      expect(refused.type).toMatch(/requester-not-eligible$/);
      expect((await runInTenant(owner, tenant.id, (tx) => tx.regularizationRequest.findUniqueOrThrow({ where: { id: forToday.id } }))).status).toBe('PENDING');
      expect((await punchesOf(e.id)).filter((p) => p.source === 'REGULARIZATION')).toEqual([]);
      await decide(admin, earlier.id, 'approve').expect(200);
      expect(bodyOf<{ request: RequestBody }>(await reject(admin, forToday.id).expect(200)).request.status).toBe('REJECTED');

      // The API cannot take a past date out of an assignment; a data correction can.
      const f = await person();
      const unassigned = await requestFor(f.cookie, body(daysAgo(3)));
      await runInTenant(owner, tenant.id, (tx) => tx.shiftAssignment.updateMany({ where: { userId: f.id }, data: { startDate: new Date(`${daysAgo(1)}T00:00:00Z`) } }));
      expect(problemOf(await decide(admin, unassigned.id, 'approve').expect(409))).toMatchObject({ reason: 'no-shift-assignment' });
      expect((await auditActions(owner, tenant.id, unassigned.id)).map((row) => row.action)).toEqual(['regularization_request.created']);
    });

    it('shows approvers no position, accuracy, device, or selfie in any response', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const selfieKey = `selfies/${randomUUID()}.jpg`;
      const date = daysAgo(2);
      await punchAt(e.id, 'IN', date, 600, { selfieKey, deviceId: 'device-test-1' });
      await recompute(e.id, date);
      const approved = await requestFor(e.cookie, body(date, { correctionType: 'MISSED_OUT' }));
      const rejected = await requestFor(e.cookie, body(daysAgo(3)));

      const list = await pending(manager.cookie);
      expect(list.find((item) => item.id === approved.id)?.punches).toHaveLength(1);
      const responses: unknown[] = [
        list,
        bodyOf(await decide(manager.cookie, approved.id, 'approve').expect(200)),
        bodyOf(await reject(manager.cookie, rejected.id).expect(200)),
      ];
      const forbidden = ['lat', 'lng', 'position', 'accuracyM', 'distanceM', 'withinGeofence', 'geofenceId', 'deviceId', 'selfieKey'];
      for (const response of responses) {
        expect(keysDeep(response).filter((key) => forbidden.includes(key))).toEqual([]);
        expect(JSON.stringify(response)).not.toContain(selfieKey);
        expect(JSON.stringify(response)).not.toContain('device-test-1');
      }
    });

    it('keeps the reason and comments out of the audit table, recording only their lengths', async () => {
      const e = await person();
      const marker = () => `Marker ${randomUUID()}`;
      const [reasonA, reasonB, reasonC, approveComment, rejectComment] = [marker(), marker(), marker(), marker(), marker()];
      const a = await requestFor(e.cookie, body(daysAgo(1), { reason: reasonA }));
      await decide(admin, a.id, 'approve', { comment: approveComment }).expect(200);
      const b = await requestFor(e.cookie, body(daysAgo(2), { reason: reasonB }));
      await decide(admin, b.id, 'reject', { comment: rejectComment }).expect(200);
      const c = await requestFor(e.cookie, body(daysAgo(3), { reason: reasonC }));
      await decide(e.cookie, c.id, 'cancel').expect(200);

      const rows = await auditActions(owner, tenant.id);
      const dump = JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
      for (const text of [reasonA, reasonB, reasonC, approveComment, rejectComment]) {
        expect(dump).not.toContain(text);
      }
      const approvedRow = rows.find((row) => row.entityId === a.id && row.action === 'regularization_request.approved');
      expect(approvedRow).toMatchObject({
        before: { id: a.id, status: 'PENDING', proposedIn: a.proposedIn, proposedOut: a.proposedOut, reasonLength: reasonA.length, reviewCommentLength: null },
        after: { id: a.id, status: 'APPROVED', reasonLength: reasonA.length, reviewCommentLength: approveComment.length },
      });
      const rejectedRow = rows.find((row) => row.entityId === b.id && row.action === 'regularization_request.rejected');
      expect(rejectedRow).toMatchObject({ after: { status: 'REJECTED', reviewCommentLength: rejectComment.length } });
      for (const row of rows.filter((r) => r.entityType === 'RegularizationRequest')) {
        expect(Object.keys({ ...(row.before as object | null), ...(row.after as object | null) })).not.toEqual(expect.arrayContaining(['reason']));
        expect(Object.keys({ ...(row.before as object | null), ...(row.after as object | null) })).not.toEqual(expect.arrayContaining(['reviewComment']));
      }
    });
  });

  describe('a date that already has an approved correction', () => {
    const requestRow = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.regularizationRequest.findUniqueOrThrow({ where: { id } }));
    const regularizationPunchesOf = async (userId: string) =>
      (await punchesOf(userId)).filter((p) => p.source === 'REGULARIZATION').map((p) => [p.regularizationRequestId, p.type, p.occurredAt.toISOString()]);
    /** A first correction (09:00 to 18:00), approved, and a second WRONG_TIMES request (10:00 to 18:00) for the same date. */
    async function correctedTwice(e: { id: string; cookie: string }, date: string) {
      const first = await requestFor(e.cookie, body(date));
      await decide(admin, first.id, 'approve').expect(200);
      t.clock.advance(1000);
      const second = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 600) }));
      return { first, second };
    }

    it('allows only WRONG_TIMES, inside the window; approving it supersedes the first, keeps its punches, and the day follows the second', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const date = daysAgo(2);
      const first = await requestFor(e.cookie, body(date));
      await decide(admin, first.id, 'approve').expect(200);
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', firstIn: new Date(at(date, 540)), workedMinutes: 480 });

      for (const correctionType of ['MISSED_BOTH', 'MISSED_IN', 'MISSED_OUT']) {
        const refused = problemOf(await create(e.cookie, body(date, { correctionType })).expect(422));
        expect(refused).toMatchObject({ correctionType, regularized: true });
        expect(refused.type).toMatch(/correction-type-mismatch$/);
      }
      expect(problemOf(await create(e.cookie, body(daysAgo(8), { correctionType: 'WRONG_TIMES' })).expect(422)).type).toMatch(/regularization-window-closed$/);

      t.clock.advance(1000);
      const second = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 600) }));
      const [item] = (await pending(manager.cookie)).filter((p) => p.id === second.id);
      expect(item).toMatchObject({ supersedesRequestId: first.id, supersededByRequestId: null, day: { status: 'REGULARIZATION_PENDING' } });

      const approved = bodyOf<{ request: RequestBody & { supersededByRequestId: string | null }; day: DayBody }>(await decide(manager.cookie, second.id, 'approve').expect(200));
      expect(approved.request).toMatchObject({ status: 'APPROVED', supersededByRequestId: null });
      expect(approved.day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 600), workedMinutes: 420 });
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'PRESENT', firstIn: new Date(at(date, 600)), workedMinutes: 420, punchCount: 4 });
      expect(await requestRow(first.id)).toMatchObject({ status: 'APPROVED', supersededByRequestId: second.id });
      const kept = await regularizationPunchesOf(e.id);
      expect(kept).toHaveLength(4);
      expect(kept).toEqual(
        expect.arrayContaining([
          [first.id, 'IN', at(date, 540)],
          [second.id, 'IN', at(date, 600)],
          [first.id, 'OUT', at(date, 1080)],
          [second.id, 'OUT', at(date, 1080)],
        ]),
      );
      const mine = bodyOf<{ items: (RequestBody & { supersededByRequestId: string | null })[] }>(await apiGet(t.server, `${BASE}/mine`).set('Cookie', e.cookie).expect(200)).items;
      expect(mine.find((r) => r.id === first.id)?.supersededByRequestId).toBe(second.id);

      // A recompute from stored state gives the same day; the stale sweep has nothing to do.
      await recompute(e.id, date);
      expect(await dayOf(e.id, date)).toMatchObject({ firstIn: new Date(at(date, 600)), workedMinutes: 420 });
      const stale = await runInTenant(owner, tenant.id, (tx) => t.app.get(PunchRepository).staleDays(tx, today()));
      expect(stale.filter((day) => day.userId === e.id)).toEqual([]);

      const [superseded] = (await auditActions(owner, tenant.id, first.id)).filter((row) => row.action === 'regularization_request.superseded');
      expect(superseded).toMatchObject({ actorId: manager.id, before: { id: first.id, supersededByRequestId: null }, after: { id: first.id, supersededByRequestId: second.id } });
      expect(Object.keys({ ...(superseded.before as object), ...(superseded.after as object) }).sort()).toEqual(['id', 'supersededByRequestId']);
      expect((await auditActions(owner, tenant.id, second.id)).map((row) => row.action)).toEqual(['regularization_request.created', 'regularization_request.approved']);
    });

    it('leaves the first in force when the second is rejected or cancelled', async () => {
      const e = await person();
      const date = daysAgo(2);
      const { first, second } = await correctedTwice(e, date);
      expect(await dayOf(e.id, date)).toMatchObject({ status: 'REGULARIZATION_PENDING' });
      expect(bodyOf<{ day: DayBody }>(await reject(admin, second.id).expect(200)).day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 540), workedMinutes: 480 });
      expect(await requestRow(first.id)).toMatchObject({ supersededByRequestId: null });

      t.clock.advance(1000);
      const third = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 630) }));
      expect(bodyOf<{ day: DayBody }>(await decide(e.cookie, third.id, 'cancel').expect(200)).day).toMatchObject({ status: 'PRESENT', firstIn: at(date, 540), workedMinutes: 480 });
      expect(await requestRow(first.id)).toMatchObject({ supersededByRequestId: null });
      expect((await regularizationPunchesOf(e.id)).map(([requestId]) => requestId)).toEqual([first.id, first.id]);
      expect((await auditActions(owner, tenant.id, first.id)).map((row) => row.action)).toEqual(['regularization_request.created', 'regularization_request.approved']);
    });

    it('allows at most 3 approved corrections per date, checked on create and again on approval', async () => {
      const e = await person();
      const date = daysAgo(2);
      const { first, second } = await correctedTwice(e, date);
      await decide(admin, second.id, 'approve').expect(200);
      t.clock.advance(1000);
      const third = await requestFor(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 630) }));
      await decide(admin, third.id, 'approve').expect(200);
      const refused = problemOf(await create(e.cookie, body(date, { correctionType: 'WRONG_TIMES', proposedIn: at(date, 660) })).expect(409));
      expect(refused).toMatchObject({ limit: 3 });
      expect(refused.type).toMatch(/date-correction-limit$/);
      expect([await requestRow(first.id), await requestRow(second.id), await requestRow(third.id)].map((r) => r.supersededByRequestId)).toEqual([second.id, third.id, null]);
      await create(e.cookie, body(daysAgo(3))).expect(201);

      // The approval check: the date reaches 3 approved corrections while a request is open (only a data correction can do this).
      const f = await person();
      const { first: fFirst, second: fSecond } = await correctedTwice(f, date);
      let supersededBy = fFirst.id;
      for (let n = 0; n < 2; n += 1) {
        const extra = await runInTenant(owner, tenant.id, (tx) =>
          tx.regularizationRequest.create({
            data: {
              tenantId: tenant.id,
              userId: f.id,
              workDate: new Date(`${date}T00:00:00Z`),
              correctionType: 'MISSED_BOTH',
              proposedIn: zonedInstant(date, 540, TZ),
              proposedOut: zonedInstant(date, 1080, TZ),
              reason: REASON,
              status: 'APPROVED',
              reviewerId: e.id,
              reviewedAt: new Date(t.clock.now().getTime() - 3600_000),
              supersededByRequestId: supersededBy,
            },
          }),
        );
        supersededBy = extra.id;
      }
      expect(problemOf(await decide(admin, fSecond.id, 'approve').expect(409)).type).toMatch(/date-correction-limit$/);
      expect(await requestRow(fSecond.id)).toMatchObject({ status: 'PENDING' });
      expect(await requestRow(fFirst.id)).toMatchObject({ supersededByRequestId: null });
      await reject(admin, fSecond.id).expect(200);
    });

    it('lets one of two concurrent approvals win; the first is superseded once', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const date = daysAgo(2);
      const { first, second } = await correctedTwice(e, date);
      const both = await Promise.all([decide(manager.cookie, second.id, 'approve'), decide(admin, second.id, 'approve')]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(problemOf(both.find((r) => r.status === 409)!).type).toMatch(/regularization-request-closed$/);
      expect(await requestRow(first.id)).toMatchObject({ supersededByRequestId: second.id });
      const inForce = await runInTenant(owner, tenant.id, (tx) =>
        tx.regularizationRequest.findMany({ where: { userId: e.id, status: 'APPROVED', supersededByRequestId: null }, select: { id: true } }),
      );
      expect(inForce).toEqual([{ id: second.id }]);
      expect((await auditActions(owner, tenant.id, first.id)).filter((row) => row.action === 'regularization_request.superseded')).toHaveLength(1);
      expect((await regularizationPunchesOf(e.id)).filter(([requestId]) => requestId === second.id)).toHaveLength(2);
    });

    it('still blocks self-approval and re-checks eligibility; a refused approval supersedes nothing', async () => {
      const self = await person({ role: 'TENANT_ADMIN' });
      const date = daysAgo(2);
      const { first, second } = await correctedTwice(self, date);
      expect(problemOf(await decide(self.cookie, second.id, 'approve').expect(403)).type).toMatch(/self-approval-forbidden$/);
      expect(await requestRow(first.id)).toMatchObject({ supersededByRequestId: null });

      advanceToLocalMinute(20 * 60);
      const e = await person();
      const forToday = await correctedTwice(e, today());
      await apiPost(t.server, `/users/${e.id}/deactivate`).set('Cookie', admin).send({}).expect(200);
      expect(problemOf(await decide(admin, forToday.second.id, 'approve').expect(409))).toMatchObject({ reason: 'not-active-on-date' });
      expect(await requestRow(forToday.first.id)).toMatchObject({ supersededByRequestId: null });
      expect(await requestRow(forToday.second.id)).toMatchObject({ status: 'PENDING' });
      expect((await regularizationPunchesOf(e.id)).map(([requestId]) => requestId)).toEqual([forToday.first.id, forToday.first.id]);
      await decide(admin, second.id, 'approve').expect(200);
    });
  });

  describe('who decides', () => {
    it.each([
      ['TENANT_ADMIN', 'TENANT'],
      ['HR_ADMIN', 'TENANT'],
      ['SITE_ADMIN', 'SITE'],
    ] as const)('a %s cannot approve or reject their own request (scope %s)', async (role, scope) => {
      const self = await person({ role, scope, scopeId: scope === 'SITE' ? site : null });
      const request = await requestFor(self.cookie, body(daysAgo(2)));
      expect(problemOf(await decide(self.cookie, request.id, 'approve').expect(403)).type).toMatch(/self-approval-forbidden$/);
      expect(problemOf(await reject(self.cookie, request.id).expect(403)).type).toMatch(/self-approval-forbidden$/);
      expect(await pendingIds(self.cookie)).not.toContain(request.id);
      expect(await pendingIds(admin)).toContain(request.id);
      await decide(admin, request.id, 'approve').expect(200);
    });

    it("limits a manager to their reports' requests; a requester without a manager goes to other approvers in scope", async () => {
      const managerA = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const managerB = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const siteAdmin = await person({ role: 'SITE_ADMIN', scope: 'SITE', scopeId: site });
      const x = await person({ managerId: managerA.id });
      const y = await person({ managerId: managerB.id });
      const z = await person();
      const [rx, ry, rz] = [await requestFor(x.cookie, body(daysAgo(2))), await requestFor(y.cookie, body(daysAgo(2))), await requestFor(z.cookie, body(daysAgo(2)))];

      const seenByB = await pendingIds(managerB.cookie);
      expect(seenByB).toContain(ry.id);
      expect(seenByB).not.toContain(rx.id);
      expect(seenByB).not.toContain(rz.id);
      expect(problemOf(await decide(managerB.cookie, rx.id, 'approve').expect(403)).type).toMatch(/out-of-scope$/);
      await reject(managerB.cookie, rx.id).expect(403);
      expect(await pendingIds(managerA.cookie)).not.toContain(rz.id);
      await decide(managerA.cookie, rz.id, 'approve').expect(403);

      expect(await pendingIds(siteAdmin.cookie)).toEqual(expect.arrayContaining([rx.id, ry.id, rz.id]));
      await decide(siteAdmin.cookie, rz.id, 'approve').expect(200);
      await decide(managerA.cookie, rx.id, 'approve').expect(200);
      expect(problemOf(await apiGet(t.server, `${BASE}/pending`).set('Cookie', x.cookie).expect(403)).type).toMatch(/permission-denied$/);
    });

    it('lets one of two concurrent decisions win; the other gets 409', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      const regularizationPunches = async () => (await punchesOf(e.id)).filter((p) => p.source === 'REGULARIZATION').length;

      const first = await requestFor(e.cookie, body(daysAgo(2)));
      const [approve, rejectResponse] = await Promise.all([decide(manager.cookie, first.id, 'approve'), reject(admin, first.id)]);
      expect([approve.status, rejectResponse.status].sort()).toEqual([200, 409]);
      expect(problemOf(approve.status === 409 ? approve : rejectResponse).type).toMatch(/regularization-request-closed$/);
      const winner = approve.status === 200 ? 'APPROVED' : 'REJECTED';
      expect((await runInTenant(owner, tenant.id, (tx) => tx.regularizationRequest.findUniqueOrThrow({ where: { id: first.id } }))).status).toBe(winner);
      expect(await regularizationPunches()).toBe(winner === 'APPROVED' ? 2 : 0);

      const second = await requestFor(e.cookie, body(daysAgo(3)));
      const both = await Promise.all([decide(manager.cookie, second.id, 'approve'), decide(admin, second.id, 'approve')]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(problemOf(both.find((r) => r.status === 409)!).type).toMatch(/regularization-request-closed$/);
      expect(await regularizationPunches()).toBe(winner === 'APPROVED' ? 4 : 2);
      const decisions = (await auditActions(owner, tenant.id, second.id)).map((row) => row.action);
      expect(decisions).toEqual(['regularization_request.created', 'regularization_request.approved']);
    });
  });

  it('keeps every route inside the tenant', async () => {
    const e = await person();
    const request = await requestFor(e.cookie, body(daysAgo(2)));
    const other = await seedTenant(owner);
    const otherAdmin = await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN');
    const otherSite = await createUnit(t.server, otherAdmin.cookie, 'sites', {});
    const otherShift = await createShiftViaApi(t.server, otherAdmin.cookie, { workingDays: ALL_WEEK });
    const outsider = await person({ forTenant: other, siteId: otherSite, shiftId: otherShift, cookie: otherAdmin.cookie });

    await decide(otherAdmin.cookie, request.id, 'approve').expect(404);
    await reject(otherAdmin.cookie, request.id).expect(404);
    await decide(outsider.cookie, request.id, 'cancel').expect(404);
    expect(await pendingIds(otherAdmin.cookie)).not.toContain(request.id);
    const own = await requestFor(outsider.cookie, body(daysAgo(2)));
    expect(bodyOf<{ items: RequestBody[] }>(await apiGet(t.server, `${BASE}/mine`).set('Cookie', outsider.cookie).expect(200)).items.map((r) => r.id)).toEqual([own.id]);
    expect(await pendingIds(admin)).not.toContain(own.id);
    await decide(admin, own.id, 'approve').expect(404);
    await decide(e.cookie, own.id, 'cancel').expect(404);
    expect((await runInTenant(owner, tenant.id, (tx) => tx.regularizationRequest.findUniqueOrThrow({ where: { id: request.id } }))).status).toBe('PENDING');
    expect(await dayOf(outsider.id, daysAgo(2), other)).toMatchObject({ status: 'REGULARIZATION_PENDING' });
  });
});
