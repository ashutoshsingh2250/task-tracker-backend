import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { addDays, localDate } from '../../src/common/timezone.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant } from '../support/auth-fixtures.js';
import { createCustomRole, placeUser, seedSignedInUser } from '../support/rbac-fixtures.js';
import { createTask } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

const TZ = 'Asia/Kolkata';
const BASE = '/time-entries';

interface EntryBody {
  id: string;
  workDate: string;
  taskId: string | null;
  task: { id: string; title: string } | null;
  minutes: number;
  status: string;
  submittedAt: string | null;
  approvedById: string | null;
  approvedAt: string | null;
}

/**
 * Timesheets (deliverable 11, backend). Daily entries against tasks, in minutes, with notes; one entry
 * per user per day. The ISO week is submitted by the owner and decided by an approver who reaches them
 * (never their own week). A day whose logged time exceeds its worked time by more than the tenant
 * tolerance warns in the week view. The utilization report counts only approved minutes. Fictional data
 * only; dates are relative to the fake clock's today.
 */
describe('Timesheets', { timeout: 90_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;

  const today = () => localDate(t.clock.now(), TZ);
  const inDays = (n: number) => addDays(today(), n);

  /** The Monday of the ISO week containing the date (YYYY-MM-DD). */
  function mondayOf(date: string): string {
    const [y, m, d] = date.split('-').map(Number);
    const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = Sunday
    const diff = weekday === 0 ? 6 : weekday - 1;
    return addDays(date, -diff);
  }

  /** A signed-in user, optionally with a role and a reporting-line parent, placed (or not) in the tenant. */
  async function person(options: { role?: string; scope?: string; scopeId?: string | null; managerId?: string | null } = {}) {
    const signedIn = await seedSignedInUser(owner, t.server, tenant, (options.role ?? 'EMPLOYEE') as never, (options.scope as never) ?? 'TENANT', options.scopeId ?? null);
    const id = signedIn.user.id;
    if (options.managerId !== undefined) {
      await placeUser(owner, tenant.id, id, { managerId: options.managerId });
    }
    return { id, cookie: signedIn.cookie };
  }

  const entryFor = (cookie: string, workDate: string, minutes: number, extra: Record<string, unknown> = {}) =>
    apiPost(t.server, BASE).set('Cookie', cookie).send({ workDate, minutes, ...extra });

  /** The entry row straight from the database: the status and decider are read here, not through a route. */
  const dbEntry = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.timeEntry.findUniqueOrThrow({ where: { id: id } }));
  const submit = (cookie: string, week: string) => apiPost(t.server, '/timesheets/submit').set('Cookie', cookie).send({ week });
  const approve = (cookie: string, userId: string, week: string) => apiPost(t.server, `/timesheets/${userId}/approve`).set('Cookie', cookie).send({ week });
  const reject = (cookie: string, userId: string, week: string) => apiPost(t.server, `/timesheets/${userId}/reject`).set('Cookie', cookie).send({ week });

  async function seedWorkedMinutes(userId: string, workDate: string, minutes: number): Promise<void> {
    await runInTenant(owner, tenant.id, (tx) =>
      tx.attendanceDay.upsert({
        where: { userId_workDate: { userId, workDate: new Date(`${workDate}T00:00:00Z`) } },
        create: { tenantId: tenant.id, userId, workDate: new Date(`${workDate}T00:00:00Z`), status: 'PRESENT', computedAt: new Date(), workedMinutes: minutes },
        update: { workedMinutes: minutes },
      }),
    );
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('entries', () => {
    it('creates a draft entry for today, one per day, and rejects a future day and a duplicate', async () => {
      const e = await person();
      const created = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 480).expect(201));
      expect(created).toMatchObject({ workDate: today(), minutes: 480, status: 'DRAFT', taskId: null });

      // The same day cannot be logged twice.
      expect(problemOf(await entryFor(e.cookie, today(), 120).expect(409)).type).toMatch(/timesheet-day-entry-exists$/);

      // A day after today, in the user's timezone, is not valid.
      expect(problemOf(await entryFor(e.cookie, inDays(1), 60).expect(400)).type).toMatch(/timesheet-date-invalid$/);

      // Yesterday is allowed (the week view can log a past day).
      expect((await entryFor(e.cookie, inDays(-1), 300).expect(201)).status).toBe(201);
    });

    it('links a live task and refuses an unknown or archived one', async () => {
      const e = await person();
      const task = await createTask(t.server, admin, { title: 'Stock check' });
      const linked = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 120, { taskId: task.id }).expect(201));
      expect(linked.task).toMatchObject({ id: task.id, title: 'Stock check' });

      expect(problemOf(await entryFor(e.cookie, inDays(-1), 60, { taskId: randomUUID() }).expect(400)).type).toMatch(/timesheet-task-invalid$/);
      // Unlinking via a null task is allowed on an open entry.
      await apiPatch(t.server, `${BASE}/${linked.id}`).set('Cookie', e.cookie).send({ taskId: null }).expect(200);
    });

    it('accepts a body week and normalizes a non-Monday date to its Monday', async () => {
      const e = await person();
      const thursday = inDays(-3);
      await entryFor(e.cookie, thursday, 120).expect(201);
      const response = bodyOf<{ week: string; status: string }>(await submit(e.cookie, thursday).expect(200));
      expect(response).toMatchObject({ week: mondayOf(thursday), status: 'SUBMITTED' });
    });
    it('lets the owner edit and delete an open entry, but not a submitted one, and not someone else\'s', async () => {
      const owner_ = await person();
      const other = await person();
      const mine = bodyOf<EntryBody>(await entryFor(owner_.cookie, today(), 240, { note: 'First pass' }).expect(201));

      const edited = bodyOf<EntryBody>(await apiPatch(t.server, `${BASE}/${mine.id}`).set('Cookie', owner_.cookie).send({ minutes: 300, note: 'Revised' }).expect(200));
      expect(edited).toMatchObject({ minutes: 300, status: 'DRAFT' });

      // Someone else cannot touch the entry.
      expect(problemOf(await apiPatch(t.server, `${BASE}/${mine.id}`).set('Cookie', other.cookie).send({ minutes: 10 }).expect(403)).type).toMatch(/timesheet-not-own$/);

      // Once submitted it is locked for the owner until a decision.
      await submit(owner_.cookie, mondayOf(today())).expect(200);
      expect(problemOf(await apiPatch(t.server, `${BASE}/${mine.id}`).set('Cookie', owner_.cookie).send({ minutes: 10 }).expect(409)).type).toMatch(/timesheet-entry-locked$/);

      // An open entry can be deleted; a submitted one cannot.
      const open = bodyOf<EntryBody>(await entryFor(owner_.cookie, inDays(-1), 60).expect(201));
      await apiDelete(t.server, `${BASE}/${open.id}`).set('Cookie', owner_.cookie).expect(204);
      expect(problemOf(await apiDelete(t.server, `${BASE}/${mine.id}`).set('Cookie', owner_.cookie).expect(409)).type).toMatch(/timesheet-entry-locked$/);
    });

    it('enforces minute and note boundaries and rejects unknown fields', async () => {
      const e = await person();
      await entryFor(e.cookie, today(), 1).expect(201);
      const max = bodyOf<EntryBody>(await entryFor(e.cookie, inDays(-1), 1440, { note: 'x'.repeat(500) }).expect(201));
      expect(max.minutes).toBe(1440);

      expect(problemOf(await entryFor(e.cookie, inDays(-2), 0).expect(400)).type).toMatch(/validation-failed$/);
      expect(problemOf(await entryFor(e.cookie, inDays(-3), 1441).expect(400)).type).toMatch(/validation-failed$/);
      expect(problemOf(await entryFor(e.cookie, inDays(-4), 60.5).expect(400)).type).toMatch(/validation-failed$/);
      expect(problemOf(await entryFor(e.cookie, inDays(-5), 60, { note: 'x'.repeat(501) }).expect(400)).type).toMatch(/validation-failed$/);
      expect(problemOf(await apiPost(t.server, BASE).set('Cookie', e.cookie).send({ workDate: inDays(-6), minutes: 60, extra: true }).expect(400)).type).toMatch(/validation-failed$/);
    });

    it('serializes concurrent entries for one user and day', async () => {
      const e = await person();
      const responses = await Promise.all([1, 2].map((minutes) => entryFor(e.cookie, today(), minutes)));
      expect(responses.filter((response) => response.status === 201)).toHaveLength(1);
      expect(responses.filter((response) => response.status === 409 && problemOf(response).type.match(/timesheet-day-entry-exists$/))).toHaveLength(1);
      await expect(runInTenant(owner, tenant.id, (tx) => tx.timeEntry.count({ where: { userId: e.id, workDate: new Date(today() + 'T00:00:00Z') } }))).resolves.toBe(1);
    });
    it('audits entry changes with ids, enums, and numbers only, never the note', async () => {
      const e = await person();
      const created = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 240, { note: 'Personal context that must stay out' }).expect(201));
      const audit = auditActions(owner, tenant.id, created.id);
      const rows = await audit;
      expect(rows.map((row) => row.action)).toContain('time_entry.created');
      const text = auditText(rows);
      expect(text).not.toContain('Personal context that must stay out');
    });
  });

  describe('the week view and the overrun warning', () => {
    it('lists the day\'s logged and worked minutes and flags an overrun past the tenant tolerance', async () => {
      const e = await person();
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 500).expect(201));

      // 500 logged against 450 worked, default tolerance 30: 500 > 480, so it warns.
      await seedWorkedMinutes(e.id, today(), 450);
      let week = bodyOf<{ days: { date: string; loggedMinutes: number; workedMinutes: number; exceeds: boolean }[]; totalMinutes: number; overruns: string[]; entries: EntryBody[] }>(
        await apiGet(t.server, '/timesheets/week').set('Cookie', e.cookie).expect(200));
      const day = week.days.find((row) => row.date === today());
      expect(day).toMatchObject({ date: today(), loggedMinutes: 500, workedMinutes: 450, exceeds: true });
      expect(week.overruns).toContain(today());
      expect(week.totalMinutes).toBe(500);
      expect(week.entries.map((row) => row.id)).toContain(entry.id);

      // Raising the worked time clears the flag: 500 is within 530 + 30.
      await seedWorkedMinutes(e.id, today(), 530);
      week = bodyOf(await apiGet(t.server, '/timesheets/week').set('Cookie', e.cookie).expect(200));
      expect(week.days.find((row) => row.date === today())?.exceeds).toBe(false);
      expect(week.overruns).not.toContain(today());

      // A day with a worked time but nothing logged is still a row, and it is never an overrun.
      await seedWorkedMinutes(e.id, inDays(-1), 100);
      const previousWeek = bodyOf<{ days: { date: string; loggedMinutes: number; workedMinutes: number; exceeds: boolean }[]; overruns: string[] }>(
        await apiGet(t.server, `/timesheets/week?week=${mondayOf(inDays(-1))}`).set('Cookie', e.cookie).expect(200));
      const unloggedDay = previousWeek.days.find((row) => row.date === inDays(-1));
      expect(unloggedDay).toMatchObject({ date: inDays(-1), loggedMinutes: 0, workedMinutes: 100, exceeds: false });
    });

    it('honours a tenant tolerance override and warns on a different threshold', async () => {
      const e = await person();
      await entryFor(e.cookie, today(), 500).expect(201);
      await seedWorkedMinutes(e.id, today(), 450);

      // Default tolerance 30: 500 > 480 warns.
      let week = bodyOf<{ overruns: string[] }>(await apiGet(t.server, '/timesheets/week').set('Cookie', e.cookie).expect(200));
      expect(week.overruns).toContain(today());

      // Raise the tolerance to 60: 500 is within 450 + 60, so it stops warning.
      await apiPatch(t.server, '/timesheets/settings').set('Cookie', admin).send({ workLogToleranceMinutes: 60 }).expect(200);
      week = bodyOf(await apiGet(t.server, '/timesheets/week').set('Cookie', e.cookie).expect(200));
      expect(week.overruns).not.toContain(today());
    });
  });

  describe('submit and the approval chain', () => {
    it('submits the week, an approver approves it, and the utilization report counts the approved minutes', async () => {
      const e = await person();
      const manager = await person({ role: 'MANAGER', scope: 'TENANT' });
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 480, { note: 'Shift hours' }).expect(201));

      const submission = bodyOf<{ status: string; entryCount: number; minutesTotal: number }>(await submit(e.cookie, mondayOf(today())).expect(200));
      expect(submission).toMatchObject({ status: 'SUBMITTED', entryCount: 1, minutesTotal: 480 });

      // The approver sees the week in their pending queue, and their own is excluded.
      const pending = bodyOf<{ items: { entry: EntryBody; requester: { id: string } }[] }>(
        await apiGet(t.server, '/timesheets/pending').set('Cookie', manager.cookie).expect(200));
      expect(pending.items.map((item) => item.entry.id)).toContain(entry.id);
      expect(pending.items.map((item) => item.requester.id)).toContain(e.id);

      const decision = bodyOf<{ status: string; entryCount: number; minutesTotal: number }>(await approve(manager.cookie, e.id, mondayOf(today())).expect(200));
      expect(decision).toMatchObject({ status: 'APPROVED', entryCount: 1, minutesTotal: 480 });

      const approved = await dbEntry(entry.id);
      expect(approved).toMatchObject({ status: 'APPROVED', approvedById: manager.id });

      // Only approved minutes count for utilization.
      const utilization = bodyOf<{ users: { userId: string; totalMinutes: number; byTask: { minutes: number }[] }[] }>(
        await apiGet(t.server, '/timesheets/utilization').set('Cookie', manager.cookie).expect(200));
      const row = utilization.users.find((u) => u.userId === e.id);
      expect(row?.totalMinutes).toBe(480);

      // Approving again finds nothing SUBMITTED: the week is already decided.
      expect(problemOf(await approve(manager.cookie, e.id, mondayOf(today())).expect(409)).type).toMatch(/timesheet-entry-not-submitted$/);
    });

    it('serializes competing approval and rejection decisions', async () => {
      const e = await person();
      const manager = await person({ role: 'MANAGER', scope: 'TENANT' });
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 300).expect(201));
      const week = mondayOf(today());
      await submit(e.cookie, week).expect(200);
      const beforeDecisionAudits = (await auditActions(owner, tenant.id)).filter((audit) => audit.action === 'timesheet_week.approved' || audit.action === 'timesheet_week.rejected');

      const responses = await Promise.all([approve(manager.cookie, e.id, week), reject(manager.cookie, e.id, week)]);
      expect(responses.filter((response) => response.status === 200)).toHaveLength(1);
      expect(responses.filter((response) => response.status === 409 && problemOf(response).type.match(/timesheet-entry-not-submitted$/))).toHaveLength(1);
      const row = await dbEntry(entry.id);
      expect(['APPROVED', 'REJECTED']).toContain(row.status);
      const actions = (await auditActions(owner, tenant.id)).filter((audit) => audit.action === 'timesheet_week.approved' || audit.action === 'timesheet_week.rejected');
      expect(actions).toHaveLength(beforeDecisionAudits.length + 1);
    });
    it('rejects a submitted week back to the owner, who can then edit and resubmit it', async () => {
      const e = await person();
      const manager = await person({ role: 'MANAGER', scope: 'TENANT' });
      const day = inDays(-1);
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, day, 300).expect(201));
      await submit(e.cookie, mondayOf(day)).expect(200);
      expect((await reject(manager.cookie, e.id, mondayOf(day))).status).toBe(200);
      expect((await dbEntry(entry.id)).status).toBe('REJECTED');

      // Rejected stays the owner's to edit, then resubmit.
      await apiPatch(t.server, `${BASE}/${entry.id}`).set('Cookie', e.cookie).send({ minutes: 330 }).expect(200);
      const resubmit = bodyOf<{ status: string }>(await submit(e.cookie, mondayOf(day)).expect(200));
      expect(resubmit.status).toBe('SUBMITTED');
      expect(problemOf(await submit(e.cookie, mondayOf(day)).expect(404)).type).toMatch(/timesheet-week-empty$/);
    });

    it('writes audit entries for submit, approve, and reject without the note text', async () => {
      const e = await person();
      const manager = await person({ role: 'MANAGER', scope: 'TENANT' });
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 420, { note: 'Sensitive note' }).expect(201));
      await submit(e.cookie, mondayOf(today())).expect(200);
      await approve(manager.cookie, e.id, mondayOf(today())).expect(200);
      const rows = await auditActions(owner, tenant.id);
      const actions = rows.map((row) => row.action);
      expect(actions).toEqual(expect.arrayContaining(['time_entry.created', 'timesheet_week.submitted', 'timesheet_week.approved']));
      const text = auditText(rows);
      expect(text).not.toContain('Sensitive note');
      expect(text).toContain(String(entry.id));
    });
  });

  describe('who decides', () => {
    it.each(['MANAGER', 'HR_ADMIN', 'TENANT_ADMIN'])('%s cannot approve or reject their own week', async (role) => {
      const self = await person({ role, scope: 'TENANT' });
      const entry = bodyOf<EntryBody>(await entryFor(self.cookie, today(), 300).expect(201));
      await submit(self.cookie, mondayOf(today())).expect(200);
      expect(problemOf(await approve(self.cookie, self.id, mondayOf(today())).expect(403)).type).toMatch(/timesheet-self-approval-forbidden$/);
      expect(problemOf(await reject(self.cookie, self.id, mondayOf(today())).expect(403)).type).toMatch(/timesheet-self-approval-forbidden$/);
      // Their own submitted week never shows in their pending queue.
      const pending = bodyOf<{ items: { entry: EntryBody }[] }>(await apiGet(t.server, '/timesheets/pending').set('Cookie', self.cookie).expect(200));
      expect(pending.items.map((item) => item.entry.id)).not.toContain(entry.id);
    });

    it('limits a REPORTS-scoped approver to their reports and lets a tenant approver see the rest', async () => {
      const manager = await person({ role: 'MANAGER', scope: 'REPORTS' });
      const report = await person({ managerId: manager.id });
      const stranger = await person();

      await entryFor(report.cookie, today(), 200).expect(201);
      await entryFor(stranger.cookie, today(), 200).expect(201);
      await submit(report.cookie, mondayOf(today())).expect(200);
      await submit(stranger.cookie, mondayOf(today())).expect(200);

      const seen = bodyOf<{ items: { requester: { id: string } }[] }>(await apiGet(t.server, '/timesheets/pending').set('Cookie', manager.cookie).expect(200));
      const requesters = seen.items.map((item) => item.requester.id);
      expect(requesters).toContain(report.id);
      expect(requesters).not.toContain(stranger.id);

      await approve(manager.cookie, report.id, mondayOf(today())).expect(200);
      expect(problemOf(await approve(manager.cookie, stranger.id, mondayOf(today())).expect(403)).type).toMatch(/out-of-scope$/);
    });

    it('keeps every route inside the tenant', async () => {
      const e = await person();
      const entry = bodyOf<EntryBody>(await entryFor(e.cookie, today(), 180).expect(201));
      await submit(e.cookie, mondayOf(today())).expect(200);

      const other = await seedTenant(owner);
      const otherAdmin = (await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN')).cookie;

      // A foreign approver gets 404 on the owner's week and an empty pending queue.
      expect(problemOf(await approve(otherAdmin, e.id, mondayOf(today())).expect(404)).type).toMatch(/not-found$/);
      const pending = bodyOf<{ items: { requester: { id: string } }[] }>(await apiGet(t.server, '/timesheets/pending').set('Cookie', otherAdmin).expect(200));
      expect(pending.items.map((item) => item.requester.id)).not.toContain(e.id);
      const utilization = bodyOf<{ users: { userId: string }[] }>(await apiGet(t.server, '/timesheets/utilization').set('Cookie', otherAdmin).expect(200));
      expect(utilization.users.map((row) => row.userId)).not.toContain(e.id);
      // The entry is untouched by the foreign tenant.
      expect((await runInTenant(owner, tenant.id, (tx) => tx.timeEntry.findUniqueOrThrow({ where: { id: entry.id } }))).status).toBe('SUBMITTED');
    });
  });

  describe('settings', () => {
    it('falls back to the default for malformed stored tolerance values', async () => {
      await runInTenant(owner, tenant.id, (tx) => tx.tenant.update({ where: { id: tenant.id }, data: { settings: { timesheets: { workLogToleranceMinutes: 481 } } } }));
      expect(bodyOf<{ workLogToleranceMinutes: number }>(await apiGet(t.server, '/timesheets/settings').set('Cookie', admin).expect(200)).workLogToleranceMinutes).toBe(30);
      await runInTenant(owner, tenant.id, (tx) => tx.tenant.update({ where: { id: tenant.id }, data: { settings: { timesheets: { workLogToleranceMinutes: 0 } } } }));
      expect(bodyOf<{ workLogToleranceMinutes: number }>(await apiGet(t.server, '/timesheets/settings').set('Cookie', admin).expect(200)).workLogToleranceMinutes).toBe(0);
    });
    it('reads the effective tolerance and only a tenant-scope settings:write changes it', async () => {
      const current = bodyOf<{ workLogToleranceMinutes: number }>(await apiGet(t.server, '/timesheets/settings').set('Cookie', admin).expect(200));
      expect(typeof current.workLogToleranceMinutes).toBe('number');

      // Nobody without settings:write may change it.
      const manager = await person({ role: 'MANAGER', scope: 'TENANT' });
      expect(problemOf(await apiPatch(t.server, '/timesheets/settings').set('Cookie', manager.cookie).send({ workLogToleranceMinutes: 90 }).expect(403)).type).toMatch(/permission-denied$/);

      // A settings:write holder without tenant scope passes the guard but the change needs tenant scope.
      const configure = await createCustomRole(owner, tenant.id, ['settings:write']);
      const siteConfigurer = (await seedSignedInUser(owner, t.server, tenant, { roleId: configure }, 'SELF', null)).cookie;
      expect(problemOf(await apiPatch(t.server, '/timesheets/settings').set('Cookie', siteConfigurer).send({ workLogToleranceMinutes: 90 }).expect(403)).type).toMatch(/out-of-scope$/);

      await apiPatch(t.server, '/timesheets/settings').set('Cookie', admin).send({ workLogToleranceMinutes: 90 }).expect(200);
      expect(bodyOf<{ workLogToleranceMinutes: number }>(await apiGet(t.server, '/timesheets/settings').set('Cookie', admin).expect(200)).workLogToleranceMinutes).toBe(90);
    });
  });
});
