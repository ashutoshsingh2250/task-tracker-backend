import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { TaskMaintenanceService } from '../../src/tasks/task-maintenance.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { statusIds } from '../support/task-fixtures.js';
import { createTestApp, type TestApp } from '../support/test-app.js';
import { afterAll, beforeAll, describe, expect, it, inject } from 'vitest';

describe('Task recurrence and overdue reminders', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedUser>>;
  let prisma: PrismaService;
  let todoStatusId: string;
  let doneStatusId: string;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    const signedIn = await seedSignedInUser(owner, t.server, { id: tenant.id, slug: tenant.slug }, 'TENANT_ADMIN');
    admin = signedIn.user;
    const ids = await statusIds(t.server, signedIn.cookie);
    todoStatusId = ids.TODO;
    doneStatusId = ids.DONE;
    prisma = new PrismaService(inject('databaseUrls').app);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it('materializes recurring instances once across retries and preserves master fields', async () => {
    const createdAt = new Date('2026-12-01T00:00:00.000Z');
    const masterId = randomUUID();
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.task.create({ data: {
        id: masterId, tenantId: tenant.id, title: 'Daily stock count', description: 'Recurring check', statusId: todoStatusId, priority: 'HIGH',
        assigneeId: admin.id, creatorId: admin.id, startAt: new Date('2026-12-07T08:00:00Z'), dueAt: new Date('2026-12-07T09:00:00Z'),
        recurrenceRule: 'FREQ=DAILY;COUNT=5', recurrenceTimeZone: 'UTC', sortOrder: 1000, createdAt,
      } });
    });
    const service = new TaskMaintenanceService(prisma, { add: () => Promise.resolve(undefined) } );
    const now = new Date('2026-12-07T00:00:00Z');
    await service.sweep(now);
    await service.sweep(now);
    const instances = await runInTenant(owner, tenant.id, (tx) => tx.task.findMany({ where: { recurrenceSourceId: masterId }, orderBy: { recurrenceDate: 'asc' } }));
    expect(instances.map((row) => row.recurrenceDate?.toISOString().slice(0, 10))).toEqual(['2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11']);
    expect(instances.every((row) => row.assigneeId === admin.id && row.priority === 'HIGH' && row.description === 'Recurring check')).toBe(true);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.taskActivity.count({ where: { taskId: { in: instances.map((row) => row.id) } } }))).toBe(4);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { entityId: { in: instances.map((row) => row.id) }, action: 'task.recurrence_created' } }))).toBe(4);
  }, 30_000);

  it('queues one email and one in-app overdue reminder per local day, excluding done and archived tasks', async () => {
    const now = new Date('2026-12-08T12:00:00Z');
    const taskIds = [randomUUID(), randomUUID(), randomUUID()];
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.task.createMany({ data: [
        { id: taskIds[0], tenantId: tenant.id, title: 'Overdue task', statusId: todoStatusId, priority: 'MEDIUM', assigneeId: admin.id, creatorId: admin.id, dueAt: new Date('2026-12-08T10:00:00Z'), sortOrder: 2000 },
        { id: taskIds[1], tenantId: tenant.id, title: 'Done task', statusId: doneStatusId, priority: 'MEDIUM', assigneeId: admin.id, creatorId: admin.id, dueAt: new Date('2026-12-08T10:00:00Z'), completedAt: now, sortOrder: 3000 },
        { id: taskIds[2], tenantId: tenant.id, title: 'Archived task', statusId: todoStatusId, priority: 'MEDIUM', assigneeId: admin.id, creatorId: admin.id, dueAt: new Date('2026-12-08T10:00:00Z'), deletedAt: now, sortOrder: 4000 },
      ] });
    });
    const service = new TaskMaintenanceService(prisma, { add: () => Promise.resolve(undefined) } );
    await service.sweep(now);
    await service.sweep(now);
    const notifications = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { dedupeKey: { startsWith: `task-overdue:${taskIds[0]}:` } } }));
    expect(notifications.map((row) => row.channel).sort()).toEqual(['EMAIL', 'IN_APP']);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.notification.count({ where: { dedupeKey: { contains: taskIds[1] } } }))).toBe(0);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.notification.count({ where: { dedupeKey: { contains: taskIds[2] } } }))).toBe(0);
  }, 30_000);
});
