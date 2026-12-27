import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceDayService } from '../../src/attendance/attendance-day.service.js';
import { addDays, localDate, zonedInstant } from '../../src/common/timezone.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import type { SystemRoleKey } from '../../src/rbac/system-roles.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi } from '../support/attendance-fixtures.js';
import { auditActions, auditText, seedTenant } from '../support/auth-fixtures.js';
import { createUnit } from '../support/org-fixtures.js';
import { placeUser, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

const TZ = 'Asia/Kolkata';
const ALL_WEEK = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'];
const REASON = 'Attending a family event';
const NOTE = 'Approved for the family function';
const BASE = '/leave';

interface LeaveTypeBody {
  id: string;
  code: string;
  accrualDays: number;
  requiresHrApproval: boolean;
  active: boolean;
}
interface LeaveRequestBody {
  id: string;
  userId: string;
  startDate: string;
  endDate: string;
  days: number;
  status: string;
  stage: string;
  decidedById: string | null;
  reason: string | null;
}
interface BalanceBody {
  leaveTypeId: string;
  year: number;
  balanceDays: number;
  usedDays: number;
  availableDays: number;
}

/**
 * Leave requests and the manager-to-HR approval chain (deliverable 10). A tenant starts with no leave
 * types, so tests create their own through the settings route with a unique code. Dates are relative to
 * the fake clock's today; each test uses its own people. Fictional data only.
 */
describe('Leave requests', { timeout: 90_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminEmail: string;
  let site: string;
  let dayShift: string;
  let days: AttendanceDayService;
  let typeCounter = 0;

  const today = () => localDate(t.clock.now(), TZ);
  const inDays = (n: number) => addDays(today(), n);
  const yearOf = () => Number(today().slice(0, 4));

  /** A fresh leave type with a unique code; accrualDays 0 so the lazy accrual adds no credit. */
  async function freshType(extra: Record<string, unknown> = {}) {
    typeCounter += 1;
    const code = 'LV' + typeCounter;
    const response = await apiPost(t.server, BASE + '/types').set('Cookie', admin).send({
      name: code,
      code,
      accrual: 'ON_JOIN',
      accrualDays: 0,
      allowHalfDay: true,
      requiresHrApproval: false,
      ...extra,
    });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return bodyOf<LeaveTypeBody>(response);
  }

  /** A signed-in user placed at the site, active and on a shift from 40 days ago. */
  async function person(options: { role?: SystemRoleKey; scope?: string; scopeId?: string | null; managerId?: string | null } = {}) {
    const signedIn = await seedSignedInUser(owner, t.server, tenant, options.role ?? 'EMPLOYEE', (options.scope as 'TENANT') ?? 'TENANT', options.scopeId ?? null);
    const id = signedIn.user.id;
    await placeUser(owner, tenant.id, id, { siteId: site, managerId: options.managerId ?? null });
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.userActivePeriod.deleteMany({ where: { userId: id } });
      await tx.userActivePeriod.create({ data: { tenantId: tenant.id, userId: id, startedAt: zonedInstant(addDays(today(), -40), 9 * 60, TZ) } });
      await tx.user.update({ where: { id }, data: { consentAt: new Date(), consentVersion: '2026-12-01' } });
    });
    await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: id, shiftId: dayShift, effectiveFrom: addDays(today(), -40) }).expect(201);
    await runInTenant(owner, tenant.id, (tx) => tx.attendanceRecomputeRequest.deleteMany({ where: { userId: id } }));
    return { id, cookie: signedIn.cookie };
  }

  /** Seeds the user's balance row for a type + year (creditedDays 0, so manualDays is the whole credit). */
  const seedBalance = async (userId: string, typeId: string, balanceDays: number, usedDays = 0, year = yearOf()) => {
    await runInTenant(owner, tenant.id, (tx) =>
      tx.leaveBalance.create({
        data: { tenantId: tenant.id, userId, leaveTypeId: typeId, year, balanceDays, usedDays, creditedDays: 0, manualDays: balanceDays },
      }),
    );
  };

  const create = (cookie: string, payload: Record<string, unknown>) => apiPost(t.server, BASE + '/requests').set('Cookie', cookie).send(payload);
  const decide = (cookie: string, id: string, decision: 'approve' | 'reject' | 'cancel', payload: Record<string, unknown> = {}) =>
    apiPost(t.server, BASE + '/requests/' + id + '/' + decision).set('Cookie', cookie).send(payload);

  async function requestFor(cookie: string, typeId: string, start: string, end?: string, extra: Record<string, unknown> = {}): Promise<LeaveRequestBody> {
    const response = await create(cookie, { leaveTypeId: typeId, startDate: start, endDate: end ?? start, ...extra });
    expect(response.status, JSON.stringify(response.body)).toBe(201);
    return bodyOf<LeaveRequestBody>(response);
  }

  const balanceOf = async (cookie: string, userId: string, leaveTypeId: string) => {
    const page: { items: BalanceBody[] } = bodyOf(await apiGet(t.server, BASE + '/balances/' + userId).set('Cookie', cookie).expect(200));
    return page.items.find((row) => row.leaveTypeId === leaveTypeId && row.year === yearOf()) ?? null;
  };

  const dayRow = (userId: string, workDate: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findUnique({ where: { userId_workDate: { userId, workDate: new Date(workDate + 'T00:00:00Z') } } }));

  beforeAll(async () => {
    t = await createTestApp();
    // These scenarios share a single annual balance and advance the clock.
    // Start in January if their future requests could cross New Year.
    if (inDays(14).slice(0, 4) !== today().slice(0, 4)) {
      t.clock.advance(zonedInstant(inDays(14), 9 * 60, TZ).getTime() - t.clock.now().getTime());
    }
    owner = ownerClient();
    days = t.app.get(AttendanceDayService);
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    admin = signedIn.cookie;
    site = await createUnit(t.server, admin, 'sites', {});
    await createGeofenceViaApi(t.server, admin, site);
    dayShift = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60, workingDays: ALL_WEEK });
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
    t.recompute.failure = null;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('leave types', () => {
    it('creates a type under settings:write, lists it under leave:read, and keeps a manager out of settings', async () => {
      const type = await freshType({ accrualDays: 10 });
      expect(type).toMatchObject({ active: true, requiresHrApproval: false });
      const listed = bodyOf<LeaveTypeBody[]>(await apiGet(t.server, BASE + '/types').set('Cookie', admin).expect(200));
      expect(listed.map((row) => row.code)).toContain(type.code);
      const manager = await person({ role: 'MANAGER' });
      expect(problemOf(await apiPost(t.server, BASE + '/types').set('Cookie', manager.cookie).send({ name: 'X', code: 'X9', accrual: 'YEARLY', accrualDays: 5 }).expect(403)).type).toMatch(/permission-denied$/);
    });

    it('refuses a duplicate code and a deactivation while a request uses the type', async () => {
      const type = await freshType();
      expect(problemOf(await apiPost(t.server, BASE + '/types').set('Cookie', admin).send({ name: 'Dup', code: type.code, accrual: 'YEARLY', accrualDays: 1 }).expect(409)).type).toMatch(/leave-type-code-taken$/);
      const e = await person();
      await seedBalance(e.id, type.id, 5);
      await requestFor(e.cookie, type.id, inDays(4));
      expect(problemOf(await apiDelete(t.server, BASE + '/types/' + type.id).set('Cookie', admin).expect(409)).type).toMatch(/leave-type-in-use$/);
    });
  });

  describe('making a request', () => {
    it('creates a full-day request and lists it in mine', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 20);
      const request = await requestFor(e.cookie, type.id, inDays(2), inDays(4), { reason: REASON });
      expect(request).toMatchObject({
        userId: e.id,
        startDate: inDays(2),
        endDate: inDays(4),
        startDayPart: 'FULL',
        endDayPart: 'FULL',
        days: 3,
        status: 'PENDING',
        stage: 'MANAGER',
        decidedById: null,
        reason: REASON,
      });
      const mine = bodyOf<{ items: LeaveRequestBody[] }>(await apiGet(t.server, BASE + '/requests/mine').set('Cookie', e.cookie).expect(200));
      expect(mine.items.map((row) => row.id)).toEqual([request.id]);
    });

    it('refuses a start before today, dates outside the active period, and a range backwards', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 20);
      expect(problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(-1) }).expect(400)).type).toMatch(/leave-date-invalid$/);
      expect(problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(-60) }).expect(400)).type).toMatch(/leave-date-invalid$/);
      expect(problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(2), endDate: inDays(1) }).expect(400)).type).toMatch(/leave-range-invalid$/);
    });

    it('refuses a half day on a type that does not allow one', async () => {
      const type = await freshType({ allowHalfDay: false });
      const e = await person();
      await seedBalance(e.id, type.id, 20);
      expect(problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(2), startDayPart: 'FIRST_HALF' }).expect(400)).type).toMatch(/leave-range-invalid$/);
    });

    it('refuses an open overlap of the same dates', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 20);
      await requestFor(e.cookie, type.id, inDays(2), inDays(3));
      const second = problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(3), endDate: inDays(5) }).expect(409));
      expect(second.type).toMatch(/leave-open-overlap$/);
    });

    it('reserves the days of open requests against the balance', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 2);
      await requestFor(e.cookie, type.id, inDays(2));
      const refused = problemOf(await create(e.cookie, { leaveTypeId: type.id, startDate: inDays(5), endDate: inDays(6) }).expect(409));
      expect(refused.type).toMatch(/leave-balance-insufficient$/);
      expect(refused).toMatchObject({ availableDays: 1, requestedDays: 2 });
    });

    it('lets the requester cancel while pending, and no one else can', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 20);
      const request = await requestFor(e.cookie, type.id, inDays(2));
      const other = await person();
      expect(problemOf(await decide(other.cookie, request.id, 'cancel').expect(404)).type).toMatch(/not-found$/);
      await decide(e.cookie, request.id, 'cancel', { note: 'Plans changed' }).expect(200);
      const mine = bodyOf<{ items: LeaveRequestBody[] }>(await apiGet(t.server, BASE + '/requests/mine?status=CANCELLED').set('Cookie', e.cookie).expect(200));
      expect(mine.items).toHaveLength(1);
      expect(problemOf(await decide(e.cookie, request.id, 'cancel').expect(409)).type).toMatch(/leave-request-closed$/);
      expect((await auditActions(owner, tenant.id, request.id)).map((row) => row.action)).toEqual(['leave_request.created', 'leave_request.cancelled']);
    });
  });

  describe('the approval chain', () => {
    it('approves a manager-stage request, reserves the days, and recomputes the covered day to LEAVE', async () => {
      const type = await freshType();
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      await seedBalance(e.id, type.id, 10);
      const date = inDays(1);
      const request = await requestFor(e.cookie, type.id, date, date, { reason: REASON });
      await decide(manager.cookie, request.id, 'approve', { note: NOTE }).expect(200);

      const row = await runInTenant(owner, tenant.id, (tx) => tx.leaveRequest.findUniqueOrThrow({ where: { id: request.id } }));
      expect(row.status).toBe('APPROVED');
      expect(row.decidedById).toBe(manager.id);
      const balance = await balanceOf(manager.cookie, e.id, type.id);
      expect(balance).toMatchObject({ balanceDays: 10, usedDays: 1 });

      // The approval queued a recompute; the covered day stores as LEAVE once it closes.
      expect(t.recompute.drains.length).toBeGreaterThan(0);
      t.clock.advance(zonedInstant(inDays(2), 1, TZ).getTime() - t.clock.now().getTime());
      await days.recompute({ tenantId: tenant.id, userId: e.id, workDate: date });
      expect(await dayRow(e.id, date)).toMatchObject({ status: 'LEAVE', punchCount: 0 });
      const audit = auditText(await auditActions(owner, tenant.id, request.id));
      expect(audit).not.toContain(REASON);
      expect(audit).not.toContain(NOTE);
      expect(audit).toContain(String(REASON.length));
    });

    it('rejects and cancels without moving the balance', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 5);
      const rejected = await requestFor(e.cookie, type.id, inDays(2));
      await decide(admin, rejected.id, 'reject', { note: 'No' }).expect(200);
      const cancelled = await requestFor(e.cookie, type.id, inDays(5));
      await decide(e.cookie, cancelled.id, 'cancel').expect(200);
      const balance = await balanceOf(admin, e.id, type.id);
      expect(balance).toMatchObject({ balanceDays: 5, usedDays: 0, availableDays: 5 });
    });

    it('runs the HR stage: the manager approval advances it, only HR or the tenant admin finishes it', async () => {
      const type = await freshType({ requiresHrApproval: true });
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const hr = await person({ role: 'HR_ADMIN' });
      const e = await person({ managerId: manager.id });
      await seedBalance(e.id, type.id, 10);
      const request = await requestFor(e.cookie, type.id, inDays(2), inDays(3), { reason: REASON });

      await decide(manager.cookie, request.id, 'approve').expect(200);
      const advanced = await runInTenant(owner, tenant.id, (tx) => tx.leaveRequest.findUniqueOrThrow({ where: { id: request.id } }));
      expect(advanced).toMatchObject({ status: 'PENDING', stage: 'HR' });
      expect((await balanceOf(admin, e.id, type.id))?.usedDays).toBe(0);

      // A manager cannot finish the HR stage.
      expect(problemOf(await decide(manager.cookie, request.id, 'approve').expect(409)).type).toMatch(/leave-wrong-stage$/);
      await decide(hr.cookie, request.id, 'approve', { note: NOTE }).expect(200);
      const approved = await runInTenant(owner, tenant.id, (tx) => tx.leaveRequest.findUniqueOrThrow({ where: { id: request.id } }));
      expect(approved).toMatchObject({ status: 'APPROVED', stage: 'HR', decidedById: hr.id });
      expect((await balanceOf(admin, e.id, type.id))?.usedDays).toBe(2);
      expect((await auditActions(owner, tenant.id, request.id)).map((row) => row.action)).toEqual([
        'leave_request.created',
        'leave_request.manager_approved',
        'leave_request.approved',
      ]);
    });

    it('re-checks overlaps and holidays on the final approval', async () => {
      const type = await freshType();
      const e = await person();
      // The holiday can fall in January even when the overlapping requests start in December.
      const years = new Set([2, 3, 5, 6].map((offset) => Number(inDays(offset).slice(0, 4))));
      for (const year of years) await seedBalance(e.id, type.id, 30, 0, year);
      const first = await requestFor(e.cookie, type.id, inDays(2), inDays(3));
      await decide(admin, first.id, 'approve').expect(200);
      t.clock.advance(1000);
      const second = await requestFor(e.cookie, type.id, inDays(3), inDays(5));
      const refused = problemOf(await decide(admin, second.id, 'approve').expect(409));
      expect(refused.type).toMatch(/leave-overlap$/);
      expect(refused).toMatchObject({ dates: [inDays(3)] });
      await apiPost(t.server, '/holidays').set('Cookie', admin).send({ siteId: site, name: 'Plant holiday', date: inDays(6) }).expect(201);
      t.clock.advance(1000);
      const third = await requestFor(e.cookie, type.id, inDays(6), inDays(6));
      expect(problemOf(await decide(admin, third.id, 'approve').expect(409)).type).toMatch(/leave-holiday-conflict$/);
      // Rejection clears the way: the overlap is no longer approved once the first is withdrawn? No: it is approved. Reject the second instead.
      await decide(admin, second.id, 'reject').expect(200);
    });

    it('lets one of two concurrent approvals win; the other gets 409', async () => {
      const type = await freshType();
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const e = await person({ managerId: manager.id });
      await seedBalance(e.id, type.id, 10);
      const request = await requestFor(e.cookie, type.id, inDays(2));
      const both = await Promise.all([decide(manager.cookie, request.id, 'approve'), decide(admin, request.id, 'approve')]);
      expect(both.map((response) => response.status).sort()).toEqual([200, 409]);
      const row = await runInTenant(owner, tenant.id, (tx) => tx.leaveRequest.findUniqueOrThrow({ where: { id: request.id } }));
      expect(row.status).toBe('APPROVED');
      expect((await balanceOf(admin, e.id, type.id))?.usedDays).toBe(1);
      expect((await auditActions(owner, tenant.id, request.id)).filter((row2) => row2.action === 'leave_request.approved')).toHaveLength(1);
    });
  });

  describe('who decides', () => {
    it.each([
      ['TENANT_ADMIN', 'TENANT', null],
      ['HR_ADMIN', 'TENANT', null],
    ] as const)('a %s cannot approve or reject their own request', async (role, scope, scopeId) => {
      const self = await person({ role, scope, scopeId });
      const type = await freshType();
      await seedBalance(self.id, type.id, 10);
      const request = await requestFor(self.cookie, type.id, inDays(2));
      expect(problemOf(await decide(self.cookie, request.id, 'approve').expect(403)).type).toMatch(/self-approval-forbidden$/);
      expect(problemOf(await decide(self.cookie, request.id, 'reject', { note: 'No' }).expect(403)).type).toMatch(/self-approval-forbidden$/);
      const pending = bodyOf<{ items: { request: LeaveRequestBody }[] }>(await apiGet(t.server, BASE + '/requests/pending').set('Cookie', self.cookie).expect(200));
      expect(pending.items.map((item) => item.request.id)).not.toContain(request.id);
      await decide(admin, request.id, 'approve').expect(200);
    });

    it('limits a REPORTS-scoped manager to their reports and lets a tenant approver see the rest', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const other = await person();
      const report = await person({ managerId: manager.id });
      const type = await freshType();
      await seedBalance(report.id, type.id, 10);
      await seedBalance(other.id, type.id, 10);
      const reportRequest = await requestFor(report.cookie, type.id, inDays(2));
      const otherRequest = await requestFor(other.cookie, type.id, inDays(2));

      const seen = bodyOf<{ items: { request: LeaveRequestBody; requester: { id: string } }[] }>(await apiGet(t.server, BASE + '/requests/pending').set('Cookie', manager.cookie).expect(200));
      expect(seen.items.map((item) => item.request.id)).toContain(reportRequest.id);
      expect(seen.items.map((item) => item.request.id)).not.toContain(otherRequest.id);
      await decide(manager.cookie, reportRequest.id, 'approve').expect(200);
      expect(problemOf(await decide(manager.cookie, otherRequest.id, 'approve').expect(403)).type).toMatch(/out-of-scope$/);
      await decide(admin, otherRequest.id, 'approve').expect(200);

      // An employee without leave:approve cannot open the pending list at all.
      expect(problemOf(await apiGet(t.server, BASE + '/requests/pending').set('Cookie', other.cookie).expect(403)).type).toMatch(/permission-denied$/);
    });

    it('keeps every route inside the tenant', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 10);
      const request = await requestFor(e.cookie, type.id, inDays(2));
      const other = await seedTenant(owner);
      const otherAdmin = await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN');
      const otherSite = await createUnit(t.server, otherAdmin.cookie, 'sites', {});
      await createGeofenceViaApi(t.server, otherAdmin.cookie, otherSite);
      await createShiftViaApi(t.server, otherAdmin.cookie, { workingDays: ALL_WEEK });
      await decide(otherAdmin.cookie, request.id, 'approve').expect(404);
      await decide(otherAdmin.cookie, request.id, 'reject', { note: 'No' }).expect(404);
      expect(problemOf(await apiGet(t.server, BASE + '/requests/' + request.id).set('Cookie', otherAdmin.cookie).expect(404)).type).toMatch(/not-found$/);
      const pending = bodyOf<{ items: { request: LeaveRequestBody }[] }>(await apiGet(t.server, BASE + '/requests/pending').set('Cookie', otherAdmin.cookie).expect(200));
      expect(pending.items.map((item) => item.request.id)).not.toContain(request.id);
      expect((await runInTenant(owner, tenant.id, (tx) => tx.leaveRequest.findUniqueOrThrow({ where: { id: request.id } }))).status).toBe('PENDING');
    });
  });

  describe('the team calendar', () => {
    it('shows approved dates and half days without the type or reason, to everyone leave:read reaches', async () => {
      const type = await freshType();
      const e = await person();
      await seedBalance(e.id, type.id, 10);
      const request = await requestFor(e.cookie, type.id, inDays(2), inDays(4), { reason: REASON, startDayPart: 'FIRST_HALF' });
      await decide(admin, request.id, 'approve').expect(200);
      // A tenant-scoped manager reaches everyone with leave:read; an employee would see only themselves.
      const viewer = await person({ role: 'MANAGER' });
      const calendar = bodyOf<{ from: string; to: string; users: { userId: string; leaves: { startDate: string; endDate: string; startDayPart: string }[] }[] }>(
        await apiGet(t.server, BASE + '/calendar').set('Cookie', viewer.cookie).expect(200),
      );
      const path = BASE + '/calendar?limit=1';
      const page = bodyOf<{ users: { userId: string }[]; nextCursor: string | null }>(await apiGet(t.server, path).set('Cookie', viewer.cookie).expect(200));
      expect(page.users).toEqual(calendar.users.slice(0, 1));
      if (calendar.users.length > 1) {
        expect(page.nextCursor).toBeTruthy();
        const next = bodyOf<typeof page>(await apiGet(t.server, path + '&cursor=' + page.nextCursor).set('Cookie', viewer.cookie).expect(200));
        expect(next.users).toEqual(calendar.users.slice(1, 2));
      }
      await apiGet(t.server, path + '&cursor=invalid').set('Cookie', viewer.cookie).expect(400);
      const entry = calendar.users.find((row) => row.userId === e.id);
      expect(entry?.leaves.map((leave) => [leave.startDate, leave.endDate, leave.startDayPart])).toEqual([[inDays(2), inDays(4), 'FIRST_HALF']]);
      expect(JSON.stringify(calendar)).not.toContain(REASON);
      expect(JSON.stringify(calendar)).not.toContain(type.code);
    });
  });
});
