import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { REPORT_STORAGE, type ExportStorage } from '../../src/reports/export-storage.js';
import { ReportsWorkerService } from '../../src/reports/reports.processor.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { placeUser, seedSignedInUser, createCustomRole, assignRole } from '../support/rbac-fixtures.js';
import { addDays, localDate, zonedInstant } from '../../src/common/timezone.js';
import { apiDelete, apiGet, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

const BASE = '/reports';
const TZ = 'Asia/Kolkata';

class RecordingExportStorage implements ExportStorage {
  readonly available = true;
  readonly uploads: { key: string; bytes: Buffer; contentType: string }[] = [];
  readonly views: { key: string; contentType: string }[] = [];

  upload(key: string, bytes: Buffer, contentType: string): Promise<void> {
    this.uploads.push({ key, bytes, contentType });
    return Promise.resolve();
  }

  presignView(key: string, contentType: string): Promise<string> {
    this.views.push({ key, contentType });
    return Promise.resolve(`https://storage.example.test/${encodeURIComponent(key)}?expires=900`);
  }
}

interface ReportView {
  type: string;
  rows: (string | number | null)[][];
}
interface ExportView {
  id: string;
  status: string;
  url: string | null;
  error: string | null;
}

describe('Reports, Today, exports, and schedules', { timeout: 90_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let storage: RecordingExportStorage;
  let manager: { id: string; cookie: string };
  let exportActor: { id: string; cookie: string };
  let otherExportActor: { id: string; cookie: string };
  let direct: { id: string; cookie: string };
  let indirect: { id: string; cookie: string };
  let exportDirect: { id: string; cookie: string };
  let exportIndirect: { id: string; cookie: string };
  let unrelated: { id: string; cookie: string };
  let todoStatusId: string;
  let doneStatusId: string;

  const today = () => localDate(t.clock.now(), TZ);
  const task = async (input: { title: string; assigneeId: string; statusId?: string; completedAt?: Date | null; startAt?: Date; dueAt?: Date | null }) =>
    runInTenant(owner, tenant.id, async (tx) => {
      const statusId = input.statusId ?? todoStatusId;
      const count = await tx.task.count({ where: { statusId } });
      return tx.task.create({
        data: {
          tenantId: tenant.id,
          title: input.title,
          statusId,
          priority: 'HIGH',
          creatorId: manager.id,
          assigneeId: input.assigneeId,
          sortOrder: (count + 1) * 1024,
          completedAt: input.completedAt ?? null,
          startAt: input.startAt,
          dueAt: input.dueAt ?? null,
        },
      });
    });

  beforeAll(async () => {
    storage = new RecordingExportStorage();
    t = await createTestApp({ overrides: [{ token: REPORT_STORAGE, value: storage }] });
    owner = ownerClient();
    tenant = await seedTenant(owner);

    const m = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
    manager = { id: m.user.id, cookie: m.cookie };
    await assignRole(owner, tenant.id, manager.id, { roleId: await createCustomRole(owner, tenant.id, ['attendance:read']) }, 'REPORTS');
    const exportRoleId = await createCustomRole(owner, tenant.id, ['reports:read', 'reports:export']);
    const e = await seedSignedInUser(owner, t.server, tenant, { roleId: exportRoleId }, 'REPORTS');
    const e2 = await seedSignedInUser(owner, t.server, tenant, { roleId: exportRoleId }, 'REPORTS');
    exportActor = { id: e.user.id, cookie: e.cookie };
    otherExportActor = { id: e2.user.id, cookie: e2.cookie };
    const d = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    const i = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    const ed = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    const ei = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    const x = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    direct = { id: d.user.id, cookie: d.cookie };
    indirect = { id: i.user.id, cookie: i.cookie };
    exportDirect = { id: ed.user.id, cookie: ed.cookie };
    exportIndirect = { id: ei.user.id, cookie: ei.cookie };
    unrelated = { id: x.user.id, cookie: x.cookie };
    await placeUser(owner, tenant.id, direct.id, { managerId: manager.id });
    await placeUser(owner, tenant.id, indirect.id, { managerId: direct.id });
    await placeUser(owner, tenant.id, exportDirect.id, { managerId: exportActor.id });
    await placeUser(owner, tenant.id, exportIndirect.id, { managerId: exportDirect.id });
    await placeUser(owner, tenant.id, unrelated.id, { managerId: null });
    await placeUser(owner, tenant.id, exportActor.id, { managerId: manager.id });
    await placeUser(owner, tenant.id, otherExportActor.id, { managerId: null });

    const statuses = await runInTenant(owner, tenant.id, (tx) => tx.taskStatus.findMany({ select: { id: true, category: true } }));
    todoStatusId = statuses.find((status) => status.category === 'TODO')!.id;
    doneStatusId = statuses.find((status) => status.category === 'DONE')!.id;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('matches overdue links to scoped rows without leaking the pagination lookahead', async () => {
    const dueAt = new Date('2020-01-01T00:00:00Z');
    await task({ title: 'Duplicate', assigneeId: unrelated.id, dueAt: new Date('2019-01-01T00:00:00Z') });
    const first = await task({ title: 'Duplicate', assigneeId: direct.id, dueAt });
    await task({ title: 'Duplicate', assigneeId: indirect.id, dueAt: new Date('2020-01-02T00:00:00Z') });
    const report = bodyOf<{ taskIds: string[] }>(await apiGet(t.server, BASE + '/types/overdue-tasks?limit=1').set('Cookie', manager.cookie).expect(200));
    expect(report.taskIds).toEqual([first.id]);
  });

  it('limits report rows to direct and indirect reports and denies readers without reports:read', async () => {
    const completedAt = new Date(t.clock.now().getTime() - 60_000);
    await task({ title: 'Direct report task', assigneeId: direct.id, statusId: doneStatusId, completedAt });
    await task({ title: 'Indirect report task', assigneeId: indirect.id, statusId: doneStatusId, completedAt });
    await task({ title: 'Unrelated task', assigneeId: unrelated.id, statusId: doneStatusId, completedAt });

    const report = bodyOf<ReportView>(await apiGet(t.server, `${BASE}/types/task-completion?from=${today()}&to=${today()}`).set('Cookie', manager.cookie).expect(200));
    expect(report.type).toBe('task-completion');
    const path = BASE + '/types/task-completion?from=' + today() + '&to=' + today() + '&limit=1';
    const first = bodyOf<ReportView & { nextCursor: string }>(await apiGet(t.server, path).set('Cookie', manager.cookie).expect(200));
    expect(first.rows).toHaveLength(1);
    expect(first.nextCursor).toBeTruthy();
    const second = bodyOf<ReportView>(await apiGet(t.server, path + '&cursor=' + first.nextCursor).set('Cookie', manager.cookie).expect(200));
    expect(second.rows).toHaveLength(1);
    expect([...first.rows, ...second.rows]).toEqual(expect.arrayContaining(report.rows.slice(0, 2)));
    await apiGet(t.server, path + '&cursor=invalid').set('Cookie', manager.cookie).expect(400);
    const rendered = JSON.stringify(report.rows);
    expect(rendered).toContain('Test user');
    const names = await runInTenant(owner, tenant.id, (tx) => tx.user.findMany({ where: { id: { in: [manager.id, direct.id, indirect.id, unrelated.id] } }, select: { id: true, name: true } }));
    expect(report.rows.flat()[0]).not.toBe(names.find((person) => person.id === manager.id)?.name);
    expect(rendered).not.toContain(names.find((person) => person.id === unrelated.id)?.name);

    await apiGet(t.server, `${BASE}/types/task-completion`).set('Cookie', unrelated.cookie).expect(403);
  });

  it('keeps Today punch state caller-only while due tasks follow attendance scope and omits punch details', async () => {
    const workDate = new Date(`${today()}T00:00:00.000Z`);
    await runInTenant(owner, tenant.id, async (tx) => {
      for (const [userId, status] of [[manager.id, 'PRESENT'], [direct.id, 'INCOMPLETE'], [indirect.id, 'PRESENT']] as const) {
        await tx.attendanceDay.create({ data: { tenantId: tenant.id, userId, workDate, status, workedMinutes: 120, computedAt: t.clock.now(), firstIn: t.clock.now() } });
      }
    });
    const firstIn = new Date(t.clock.now().getTime() - 60 * 60_000);
    const addPunch = (type: 'IN' | 'OUT', serverTime: Date) => runInTenant(owner, tenant.id, (tx) => tx.punch.create({
      data: {
        tenantId: tenant.id,
        userId: manager.id,
        type,
        serverTime,
        occurredAt: serverTime,
        clientTime: serverTime,
        lat: 18.5204,
        lng: 73.8567,
        accuracyM: 10,
        withinGeofence: true,
        status: 'ACCEPTED',
        source: 'WEB',
        idempotencyKey: `${type}-${serverTime.getTime()}`,
        workDate,
      },
    }));
    await addPunch('IN', firstIn);
    const start = zonedInstant(today(), 0, TZ);
    const end = zonedInstant(addDays(today(), 1), 0, TZ);
    await task({ title: 'Yesterday', assigneeId: direct.id, dueAt: new Date(start.getTime() - 1) });
    await task({ title: 'Starts only', assigneeId: direct.id, startAt: start });
    await task({ title: 'Starts today', assigneeId: direct.id, startAt: start, dueAt: end });
    await task({ title: 'Tomorrow', assigneeId: direct.id, startAt: end, dueAt: end });
    await task({ title: 'Private start', assigneeId: unrelated.id, startAt: start });
    for (let i = 0; i < 11; i++) {
      await task({ title: 'Later ' + i, assigneeId: direct.id, startAt: start, dueAt: new Date(end.getTime() - 1) });
    }
    await task({ title: 'Scoped due task', assigneeId: direct.id, dueAt: new Date(t.clock.now().getTime() - 60_000) });
    await task({ title: 'Out of scope due task', assigneeId: unrelated.id, dueAt: new Date(t.clock.now().getTime() - 60_000) });

    const response = await apiGet(t.server, `${BASE}/today`).set('Cookie', manager.cookie).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const todayView = bodyOf<{ punchState: { status: string } | null; punchSession: { open: boolean; startedAt: string | null }; startingTasks: { title: string }[]; dueTasks: { title: string }[] }>(response);
    expect(todayView.punchState).toMatchObject({ status: 'INCOMPLETE', firstIn: firstIn.toISOString(), lastOut: null });
    expect(todayView.punchSession).toEqual({ open: true, startedAt: firstIn.toISOString() });
    expect(todayView.startingTasks.map((item) => item.title).sort()).toEqual(['Starts only', 'Starts today']);
    expect(todayView.dueTasks.filter((item) => item.title.startsWith('Later '))).toHaveLength(11);
    expect(todayView.dueTasks.map((item) => item.title)).toContain('Yesterday');
    expect(todayView.dueTasks.map((item) => item.title)).not.toContain('Tomorrow');
    expect(todayView.dueTasks.map((item) => item.title)).toContain('Scoped due task');
    expect(todayView.dueTasks.map((item) => item.title)).not.toContain('Out of scope due task');
    const serialized = JSON.stringify(response.body);
    for (const key of ['lat', 'lng', 'accuracyM', 'selfieKey', 'deviceId', 'ip', 'userAgent']) {
      expect(serialized).not.toContain(`"${key}"`);
    }

    const checkOut = new Date(t.clock.now().getTime());
    await addPunch('OUT', checkOut);
    const refreshed = bodyOf<{ punchState: { status: string; firstIn: string | null; lastOut: string | null }; punchSession: { open: boolean; startedAt: string | null } }>(await apiGet(t.server, `${BASE}/today`).set('Cookie', manager.cookie).expect(200));
    expect(refreshed.punchState).toMatchObject({ status: 'PRESENT', firstIn: firstIn.toISOString(), lastOut: checkOut.toISOString() });
    expect(refreshed.punchSession).toEqual({ open: false, startedAt: null });

    const nextCheckIn = new Date(t.clock.now().getTime() + 60_000);
    await addPunch('IN', nextCheckIn);
    const workingAgain = bodyOf<{ punchState: { firstIn: string | null; lastOut: string | null }; punchSession: { open: boolean; startedAt: string | null } }>(await apiGet(t.server, `${BASE}/today`).set('Cookie', manager.cookie).expect(200));
    expect(workingAgain.punchState).toMatchObject({ firstIn: firstIn.toISOString(), lastOut: checkOut.toISOString() });
    expect(workingAgain.punchSession).toEqual({ open: true, startedAt: nextCheckIn.toISOString() });
  });

  it('persists export scope, processes a CSV job, signs the result, and hides it from other users', async () => {
    await task({ title: 'Exported scoped task', assigneeId: exportDirect.id, dueAt: new Date(t.clock.now().getTime() - 60_000) });
    await task({ title: 'Never export this unrelated task', assigneeId: unrelated.id, dueAt: new Date(t.clock.now().getTime() - 60_000) });

    const created = bodyOf<{ id: string; status: string }>(await apiPost(t.server, `${BASE}/exports`).set('Cookie', exportActor.cookie).send({ type: 'overdue-tasks', format: 'CSV' }).expect(201));
    expect(created.status).toBe('QUEUED');
    const saved = await runInTenant(owner, tenant.id, (tx) => tx.reportExport.findUniqueOrThrow({ where: { id: created.id } }));
    expect(saved.scopeUserIds).toEqual(expect.arrayContaining([exportDirect.id, exportIndirect.id]));
    expect(saved.scopeUserIds).not.toEqual(expect.arrayContaining([manager.id, unrelated.id, direct.id]));

    await t.app.get(ReportsWorkerService).runExport({ tenantId: tenant.id, exportId: created.id });
    const ready = await runInTenant(owner, tenant.id, (tx) => tx.reportExport.findUniqueOrThrow({ where: { id: created.id } }));
    expect(ready.status).toBe('READY');
    expect(storage.uploads).toHaveLength(1);
    expect(storage.uploads[0].key).toBe(`exports/${tenant.id}/${created.id}.csv`);
    expect(storage.uploads[0].bytes.toString('utf8')).toContain('Exported scoped task');
    expect(storage.uploads[0].bytes.toString('utf8')).not.toContain('Never export this unrelated task');

    const status = bodyOf<ExportView>(await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', exportActor.cookie).expect(200));
    expect(status).toMatchObject({ status: 'READY', error: null });
    expect(status.url).toContain('expires=900');
    expect(storage.views).toEqual([{ key: ready.objectKey, contentType: 'text/csv; charset=utf-8' }]);
    await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', otherExportActor.cookie).expect(404);
  });

  it('runs due schedules once per local date, emails the scoped report, and allows owner cancellation', async () => {
    await task({ title: 'Scheduled scoped task', assigneeId: exportDirect.id, dueAt: new Date(t.clock.now().getTime() - 60_000) });
    const created = bodyOf<{ id: string }>(await apiPost(t.server, `${BASE}/schedules`).set('Cookie', exportActor.cookie).send({ type: 'overdue-tasks', format: 'CSV', intervalDays: 2 }).expect(201));
    const schedule = await runInTenant(owner, tenant.id, (tx) => tx.reportSchedule.findUniqueOrThrow({ where: { id: created.id } }));
    expect(schedule.scopeUserIds).toEqual(expect.arrayContaining([exportDirect.id, exportIndirect.id]));

    const sent: { recipient: string; bytes: Buffer; extension: string }[] = [];
    const sender = { send: (recipient: string, message: { bytes: Buffer; extension: string }) => {
      sent.push({ recipient, bytes: message.bytes, extension: message.extension });
      return Promise.resolve();
    } };
    const worker = t.app.get(ReportsWorkerService);
    const runAt = new Date(t.clock.now().getTime() + 1_000);
    expect(await worker.sweepSchedules(sender, runAt)).toBe(1);
    expect(await worker.sweepSchedules(sender, runAt)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0].recipient).toMatch(/@example\.test$/);
    expect(sent[0].extension).toBe('csv');
    expect(sent[0].bytes.toString('utf8')).toContain('Scheduled scoped task');
    expect(await runInTenant(owner, tenant.id, (tx) => tx.reportSchedule.findUniqueOrThrow({ where: { id: created.id } })).then((row) => row.lastRunLocalDate?.toISOString().slice(0, 10))).toBe(today());

    await apiDelete(t.server, `${BASE}/schedules/${created.id}`).set('Cookie', exportActor.cookie).expect(200);
    await expect(runInTenant(owner, tenant.id, (tx) => tx.reportSchedule.findUnique({ where: { id: created.id } }))).resolves.toBeNull();
  });
});
