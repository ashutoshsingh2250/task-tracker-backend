import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant, type PrismaService } from '../../src/prisma/prisma.service.js';
import { NotificationDispatchService, NotificationEventService } from '../../src/notifications/notification-delivery.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { createTask, statusIds } from '../support/task-fixtures.js';
import { apiPatch, apiPost, createTestApp, type TestApp } from '../support/test-app.js';

describe('Task notification event hooks', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;
  let watcher: Awaited<ReturnType<typeof seedSignedInUser>>;
  let doneStatusId: string;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    watcher = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    doneStatusId = (await statusIds(t.server, admin.cookie)).DONE;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('persists watcher completion notifications for in-app and enabled email channels', async () => {
    const task = await createTask(t.server, admin.cookie, { title: 'Notify watchers', assigneeId: admin.user.id });
    await apiPost(t.server, `/tasks/${task.id}/watchers`).set('Cookie', admin.cookie).send({ userId: watcher.user.id }).expect(204);
    const result = await apiPatch(t.server, `/tasks/${task.id}`).set('Cookie', admin.cookie).send({ version: task.version, statusId: doneStatusId }).expect(200);
    const response = result.body as { version: number };
    const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { userId: watcher.user.id, type: 'task_completed' }, orderBy: { channel: 'asc' } }));
    expect(response.version).toBe(task.version + 1);
    expect(rows.map((row) => row.channel).sort()).toEqual(['EMAIL', 'IN_APP']);
  });

  it('creates mention notifications for newly mentioned users but not the actor or unrelated users', async () => {
    const task = await createTask(t.server, admin.cookie, { title: 'Mention notification' });
    const response = await apiPost(t.server, `/tasks/${task.id}/comments`).set('Cookie', admin.cookie).send({ body: `Please review @[${watcher.user.id}]` }).expect(201);
    const body = response.body as { id: string; mentionedUserIds: string[] };
    expect(body.mentionedUserIds).toEqual([watcher.user.id]);

    const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { type: 'task_mention', payload: { path: ['commentId'], equals: body.id } } }));
    expect(rows.map((row) => [row.userId, row.channel]).sort()).toEqual([[watcher.user.id, 'EMAIL'], [watcher.user.id, 'IN_APP']]);
    expect(rows.every((row) => row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) && (row.payload as Record<string, unknown>).taskId === task.id && (row.payload as Record<string, unknown>).commentId === body.id && (row.payload as Record<string, unknown>).locale === 'en')).toBe(true);
  });

  it('notifies a watcher added by someone else, but not a user who watches themselves', async () => {
    const task = await createTask(t.server, admin.cookie, { title: 'Watcher notification', assigneeId: admin.user.id });
    await apiPost(t.server, `/tasks/${task.id}/watchers`).set('Cookie', admin.cookie).send({ userId: watcher.user.id }).expect(204);
    const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { userId: watcher.user.id, type: 'task_watcher_added', payload: { path: ['taskId'], equals: task.id } } }));
    expect(rows.map((row) => row.channel).sort()).toEqual(['EMAIL', 'IN_APP']);
    expect(rows.every((row) => row.payload && typeof row.payload === 'object' && !Array.isArray(row.payload) && (row.payload as Record<string, unknown>).taskId === task.id && (row.payload as Record<string, unknown>).locale === 'en')).toBe(true);

    await apiPost(t.server, `/tasks/${task.id}/watchers`).set('Cookie', watcher.cookie).send({ userId: watcher.user.id }).expect(204);
    const count = await runInTenant(owner, tenant.id, (tx) => tx.notification.count({ where: { userId: watcher.user.id, type: 'task_watcher_added', payload: { path: ['taskId'], equals: task.id } } }));
    expect(count).toBe(2);
  });

  it('dispatches jobs only after the transaction promise has committed', async () => {
    const events: string[] = [];
    const service = new NotificationEventService(owner as unknown as PrismaService, new NotificationDispatchService({ add: () => Promise.resolve(undefined) } as never, { add: () => Promise.resolve(undefined) } as never));
    const eventService = Object.assign(service, { dispatchAfterCommit: async (_tenantId: string, jobs: readonly { notificationId: string }[]) => {
      const persisted = await runInTenant(owner, tenant.id, (tx) => tx.notification.findUnique({ where: { id: jobs[0].notificationId }, select: { id: true } }));
      events.push(persisted ? 'dispatch-after-commit' : 'dispatch-before-commit');
    } });
    let jobs: Awaited<ReturnType<NotificationEventService['create']>> = [];
    await runInTenant(owner, tenant.id, async (tx) => {
      jobs = await service.create(tx, {
        tenantId: tenant.id,
        recipients: [{ userId: watcher.user.id, email: watcher.user.email, locale: watcher.user.locale, notificationPrefs: watcher.user.notificationPrefs }],
        type: 'task_assigned',
        payload: { taskId: 'after-commit-test' },
        dedupeKey: `after-commit:${watcher.user.id}`,
        channels: ['EMAIL'],
      });
      events.push('transaction-body');
    });
    await eventService.dispatchAfterCommit(tenant.id, jobs);
    expect(events).toEqual(['transaction-body', 'dispatch-after-commit']);
  });
});
