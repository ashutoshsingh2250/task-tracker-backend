import { localDate } from '../common/timezone.js';
import { PrismaService } from '../prisma/prisma.service.js';
import {
  TASK_OVERDUE_SWEEP_BATCH_SIZE,
  TASK_RECURRENCE_SERIES_BATCH_SIZE,
  TASK_RECURRENCE_REMINDER_EVERY_MS,
} from './task-rules.js';
import { recurrenceOccurrences } from './task-recurrence.js';
export interface ReminderEmail {
  tenantId: string;
  notificationId: string;
}

export interface ReminderEmailSender {
  send(recipient: string, message: { locale: string; title: string; dueAt: Date }): Promise<void>;
}


type TenantTx = Parameters<Parameters<PrismaService['withTenant']>[1]>[0];

type MailQueue = {
  add(name: string, data: ReminderEmail, options: Record<string, unknown>): Promise<unknown>;
};

export class TaskMaintenanceService {
  constructor(private readonly prisma: PrismaService, private readonly queue: MailQueue) {}

  async sweep(now = new Date()): Promise<void> {
    for (const tenantId of await this.prisma.activeTenantIds()) {
      try {
        await this.materialize(tenantId, now);
        const jobs = await this.enqueueOverdue(tenantId, now);
        for (const job of jobs) {
          await this.queue.add('deliver', job, {
            jobId: `task-reminder-${job.notificationId}`,
            attempts: 5,
            backoff: { type: 'exponential', delay: 5_000 },
            removeOnComplete: true,
            removeOnFail: { age: 24 * 3600 },
          });
        }
      } catch {
        // The database keeps recurrence and reminder state; a later sweep retries after transient failures.
      }
    }
  }

  async deliverReminder(job: ReminderEmail, sender: ReminderEmailSender): Promise<void> {
    const claimed = await this.prisma.withTenant(job.tenantId, async (tx) => {
      const [row] = await tx.$queryRaw<{ id: string; userId: string; payload: unknown }[]>`
        UPDATE notifications SET status = 'PENDING', attempts = attempts + 1, "updatedAt" = now()
        WHERE id = ${job.notificationId}::uuid AND channel = 'EMAIL' AND status IN ('FAILED', 'PENDING')
        RETURNING id::text AS id, "userId"::text AS "userId", payload`;
      return row ?? null;
    });
    if (!claimed) return;
    const payload = claimed.payload as { title?: string; dueAt?: string; taskId?: string };
    if (!payload.title || !payload.dueAt || !payload.taskId) return;
    const recipient = await this.prisma.withTenant(job.tenantId, (tx) => tx.user.findFirst({ where: { id: claimed.userId, status: 'ACTIVE' }, select: { email: true, locale: true } }));
    if (!recipient) return;
    try {
      await sender.send(recipient.email, { locale: recipient.locale, title: payload.title, dueAt: new Date(payload.dueAt) });
      await this.prisma.withTenant(job.tenantId, (tx) => tx.notification.updateMany({ where: { id: claimed.id, status: 'PENDING' }, data: { status: 'SENT', sentAt: new Date(), lastError: null } }).then(() => undefined));
    } catch (error) {
      const safeError = error instanceof Error ? error.name.slice(0, 100) : 'DeliveryError';
      await this.prisma.withTenant(job.tenantId, (tx) => tx.notification.updateMany({ where: { id: claimed.id, status: 'PENDING' }, data: { status: 'FAILED', lastError: safeError } }).then(() => undefined));
      throw error;
    }
  }

  private async materialize(tenantId: string, now: Date): Promise<void> {
    const masters = await this.prisma.withTenant(tenantId, (tx) => tx.task.findMany({
      where: { recurrenceRule: { not: null }, recurrenceTimeZone: { not: null }, recurrenceSourceId: null, parentId: null, deletedAt: null },
      orderBy: { id: 'asc' },
      take: TASK_RECURRENCE_SERIES_BATCH_SIZE,
      select: { id: true },
    }));
    for (const { id } of masters) {
      await this.prisma.withTenant(tenantId, (tx) => this.materializeSeries(tx, tenantId, id, now));
    }
  }

  private async materializeSeries(tx: TenantTx, tenantId: string, id: string, now: Date): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-recurrence:${id}`}, 0))`;
    const master = await tx.task.findFirst({ where: { id, recurrenceRule: { not: null }, recurrenceTimeZone: { not: null }, deletedAt: null }, select: { id: true, title: true, description: true, statusId: true, priority: true, assigneeId: true, creatorId: true, startAt: true, dueAt: true, recurrenceRule: true, recurrenceTimeZone: true, createdAt: true } });
    if (!master?.recurrenceRule || !master.recurrenceTimeZone) return;
    const last = await tx.task.findFirst({ where: { recurrenceSourceId: id }, orderBy: { recurrenceDate: 'desc' }, select: { recurrenceDate: true } });
    const occurrences = recurrenceOccurrences({ rule: master.recurrenceRule, timeZone: master.recurrenceTimeZone, startAt: master.startAt, dueAt: master.dueAt, createdAt: master.createdAt }, now, { afterDate: last?.recurrenceDate?.toISOString().slice(0, 10) ?? null });
    for (const occurrence of occurrences) {
      const status = await tx.taskStatus.findFirst({ where: { id: master.statusId, deletedAt: null }, select: { id: true, category: true } });
      const target = status ?? await tx.taskStatus.findFirst({ where: { deletedAt: null, category: 'TODO' }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, category: true } });
      if (!target) continue;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-column:${target.id}`}, 0))`;
      const [order] = await tx.$queryRaw<{ max: number | null }[]>`SELECT max("sortOrder") AS max FROM tasks WHERE "statusId" = ${target.id}::uuid AND "deletedAt" IS NULL`;
      const taskId = crypto.randomUUID();
      const occurrenceDate = new Date(`${occurrence.date}T00:00:00.000Z`);
      const [created] = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO tasks (id, "tenantId", title, description, "statusId", priority, "assigneeId", "creatorId", "startAt", "dueAt", "completedAt", "recurrenceSourceId", "recurrenceDate", "sortOrder", version, "createdAt", "updatedAt")
        VALUES (${taskId}::uuid, ${tenantId}::uuid, ${master.title}, ${master.description}, ${target.id}::uuid, ${master.priority}::"TaskPriority", ${master.assigneeId}, ${master.creatorId}::uuid, ${occurrence.startAt}, ${occurrence.dueAt}, ${target.category === 'DONE' ? now : null}, ${id}::uuid, ${occurrenceDate}::date, ${(order?.max ?? 0) + 1024}, 1, ${now}, ${now})
        ON CONFLICT ("recurrenceSourceId", "recurrenceDate") DO NOTHING RETURNING id::text AS id`;
      if (!created) continue;
      const watchers = await tx.user.findMany({ where: { id: { in: [...new Set([master.creatorId, master.assigneeId].filter((value): value is string => value !== null))] }, status: 'ACTIVE' }, select: { id: true } });
      await tx.taskWatcher.createMany({ data: watchers.map(({ id: userId }) => ({ tenantId, taskId, userId, createdAt: now, updatedAt: now })) });
      const changes = [
        { field: 'title' },
        ...(master.description === null ? [] : [{ field: 'description' }]),
        { field: 'statusId', from: null, to: target.id },
        { field: 'priority', from: null, to: master.priority },
        { field: 'assigneeId', from: null, to: master.assigneeId },
        { field: 'recurrenceSourceId', from: null, to: id },
        { field: 'recurrenceDate', from: null, to: occurrence.date },
        { field: 'startAt', from: null, to: occurrence.startAt?.toISOString() ?? null },
        { field: 'dueAt', from: null, to: occurrence.dueAt?.toISOString() ?? null },
      ];
      await tx.taskActivity.create({ data: { tenantId, taskId, actorId: null, type: 'CREATED', data: { changes }, createdAt: now, updatedAt: now } });
      await tx.auditLog.create({ data: { tenantId, actorType: 'SYSTEM', action: 'task.recurrence_created', entityType: 'Task', entityId: taskId, after: { recurrenceSourceId: id, recurrenceDate: occurrence.date, changedFields: changes.map(({ field }) => field) } } });
    }
  }

  private async enqueueOverdue(tenantId: string, now: Date): Promise<ReminderEmail[]> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const tasks = await tx.task.findMany({
        where: { deletedAt: null, dueAt: { lt: now }, status: { category: { not: 'DONE' } } },
        take: TASK_OVERDUE_SWEEP_BATCH_SIZE,
        orderBy: [{ dueAt: 'asc' }, { id: 'asc' }],
        select: { id: true, title: true, dueAt: true, assigneeId: true, creatorId: true, lastReminderLocalDate: true },
      });
      const jobs: ReminderEmail[] = [];
      for (const task of tasks) {
        const userId = task.assigneeId ?? task.creatorId;
        const recipient = await tx.user.findFirst({ where: { id: userId, status: 'ACTIVE' }, select: { id: true, timezone: true } });
        if (!recipient) continue;
        const timezone = recipient.timezone ?? await this.tenantTimezone(tx);
        const today = localDate(now, timezone);
        const lastDate = task.lastReminderLocalDate?.toISOString().slice(0, 10);
        if (lastDate === today) continue;
        const key = `task-overdue:${task.id}:${today}`;
        const claimed = await tx.task.updateMany({
          where: { id: task.id, lastReminderLocalDate: task.lastReminderLocalDate },
          data: { lastReminderLocalDate: new Date(`${today}T00:00:00.000Z`) },
        });
        if (claimed.count === 0) continue;
        const emailId = crypto.randomUUID();
        const [email] = await tx.$queryRaw<{ id: string }[]>`
          INSERT INTO notifications (id, "tenantId", "userId", type, channel, payload, status, attempts, "dedupeKey", "createdAt", "updatedAt")
          VALUES (${emailId}::uuid, ${tenantId}::uuid, ${recipient.id}::uuid, 'task_overdue', 'EMAIL', ${JSON.stringify({ taskId: task.id, title: task.title, dueAt: task.dueAt?.toISOString() })}::jsonb, 'PENDING', 0, ${`${key}:email`}, ${now}, ${now})
          ON CONFLICT ("tenantId", "dedupeKey") DO NOTHING RETURNING id::text AS id`;
        if (!email) continue;
        await tx.$queryRaw`
          INSERT INTO notifications (id, "tenantId", "userId", type, channel, payload, status, attempts, "dedupeKey", "createdAt", "updatedAt")
          VALUES (${crypto.randomUUID()}::uuid, ${tenantId}::uuid, ${recipient.id}::uuid, 'task_overdue', 'IN_APP', ${JSON.stringify({ taskId: task.id, dueAt: task.dueAt?.toISOString() })}::jsonb, 'PENDING', 0, ${`${key}:in-app`}, ${now}, ${now})
          ON CONFLICT ("tenantId", "dedupeKey") DO NOTHING`;
        await tx.task.updateMany({ where: { id: task.id }, data: { lastReminderLocalDate: new Date(`${today}T00:00:00.000Z`) } });
        jobs.push({ tenantId, notificationId: email.id });
      }
      return jobs;
    });
  }

  private async tenantTimezone(tx: TenantTx): Promise<string> {
    const [row] = await tx.$queryRaw<{ timezone: string }[]>`SELECT timezone FROM tenants WHERE id = current_setting('app.tenant_id')::uuid`;
    return row?.timezone ?? 'UTC';
  }
}

export const TASK_MAINTENANCE_QUEUE = 'task-maintenance';
export const TASK_REMINDER_QUEUE = 'task-reminders';
export const REMINDER_EMAIL_SENDER = 'REMINDER_EMAIL_SENDER';

export const taskMaintenanceInterval = TASK_RECURRENCE_REMINDER_EVERY_MS;
