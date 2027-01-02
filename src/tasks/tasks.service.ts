import { createHash, randomUUID } from 'node:crypto';
import { isUUID } from 'class-validator';
import { Injectable, Logger } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { addDays, localDate, zonedInstant } from '../common/timezone.js';
import type { TaskActivityType, TaskStatusCategory } from '../generated/prisma/client.js';
import { invalidField, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { OutOfScopeError, PermissionDeniedError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { assertVersion, isEditor, ownerOf, TaskAccessService } from './task-access.service.js';
import { recurrenceStart, RecurrenceRuleError } from './task-recurrence.js';
import { auditTask, changesJson, type TaskChangeView, taskFields, type TaskView, taskView, type TaskWarning, updateActivities } from './task-common.js';
import {
  checkDescription,
  checkTitle,
  completedAtAfter,
  datesInOrder,
  type FieldChange,
  fieldChanges,
  initialChanges,
  MAX_SUBTASKS,
  MAX_TASKS_PER_DAY,
  SORT_KEY_STEP,
  sortKeyBetween,
  type TaskPriorityValue,
} from './task-rules.js';
import { ParentArchivedError, SubtaskLimitError, TaskArchivedError, TaskDailyLimitError, TaskNotEditableError, TaskVersionConflictError } from './tasks.errors.js';
import { type TaskChange, type TaskRecord, TasksRepository } from './tasks.repository.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

export interface CreateTaskInput {
  title: string;
  description?: string | null;
  priority?: TaskPriorityValue;
  statusId?: string;
  assigneeId?: string | null;
  startAt?: string | null;
  dueAt?: string | null;
  parentId?: string;
  recurrenceRule?: string | null;
}

export interface UpdateTaskInput {
  version: number;
  title?: string;
  description?: string | null;
  priority?: TaskPriorityValue;
  statusId?: string;
  assigneeId?: string | null;
  startAt?: string | null;
  dueAt?: string | null;
  recurrenceRule?: string | null;
}

export interface MoveTaskInput {
  version: number;
  statusId: string;
  afterTaskId?: string | null;
}

const EDIT_FIELDS = ['title', 'description', 'priority', 'statusId', 'startAt', 'dueAt', 'recurrenceRule'] as const;

/**
 * Task writes (PROJECT_SPEC.md Section 8.4; docs/DECISIONS.md, "Tasks core (deliverable 9a)"). Every change
 * locks the task, checks the version the client read, writes the change with its activity rows and audit
 * entry in one transaction, and adds 1 to the version. Board order changes take the column lock first.
 */
@Injectable()
export class TasksService {
  private readonly logger = new Logger(TasksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
  ) {}

  /**
   * The creator and the assignee watch the new task. At most MAX_TASKS_PER_DAY creations per user per local
   * day, counted in the database under the creator's lock (no Redis).
   */
  async create(ctx: AuthContext, access: Access, input: CreateTaskInput, meta: RequestMeta): Promise<TaskChangeView> {
    const title = checked('title', checkTitle(input.title));
    const description = checked('description', checkDescription(input.description ?? null));
    const startAt = toDate(input.startAt);
    const dueAt = toDate(input.dueAt);
    if (!datesInOrder(startAt, dueAt)) {
      throw invalidField('dueAt', 'Choose a due time at or after the start time.');
    }
    const result = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      await this.repo.lockCreator(tx, ctx.userId);
      await this.checkDailyLimit(tx, ctx.userId, now);
      const status = await this.statusFor(tx, input.statusId);
      const assigneeId = input.assigneeId ?? null;
      if (assigneeId !== null && assigneeId !== ctx.userId) {
        await this.assertAssignable(tx, access, assigneeId);
      }
      await this.repo.lockColumn(tx, status.id);
      const parentId = input.parentId ?? null;
      if (parentId !== null) {
        await this.checkParent(tx, access, parentId);
        if (input.recurrenceRule) {
          throw invalidField('recurrenceRule', 'Subtasks cannot recur.');
        }
      }
      const recurrence = await this.checkRecurrence(tx, ctx.tenantId, ctx.userId, parentId, input.recurrenceRule ?? null, dueAt ?? startAt ?? now);
      const task = await this.repo.createTask(tx, {
        id: randomUUID(),
        tenantId: ctx.tenantId,
        title,
        description,
        statusId: status.id,
        priority: input.priority ?? 'MEDIUM',
        assigneeId,
        creatorId: ctx.userId,
        parentId,
        startAt,
        dueAt,
        completedAt: status.category === 'DONE' ? now : null,
        recurrenceRule: recurrence?.rule ?? null,
        recurrenceTimeZone: recurrence?.timeZone ?? null,
        sortOrder: sortKeyBetween(await this.repo.lastKey(tx, status.id, null), null)!,
        createdAt: now,
      });
      await this.repo.addWatcher(tx, { tenantId: ctx.tenantId, taskId: task.id, userId: ctx.userId, createdAt: now });
      if (assigneeId !== null && assigneeId !== ctx.userId) {
        await this.repo.addWatcher(tx, { tenantId: ctx.tenantId, taskId: task.id, userId: assigneeId, createdAt: now });
      }
      const changes = initialChanges(taskFields(task));
      await this.record(tx, ctx, task.id, [{ type: 'CREATED', changes }], now);
      await auditTask(tx, { tenantId: ctx.tenantId, actorId: ctx.userId, action: 'task.created', taskId: task.id, after: taskFields(task), changes, meta });
      const recipientIds = assigneeId !== null && assigneeId !== ctx.userId ? [assigneeId] : [];
      const notificationJobs = await this.createTaskNotifications(tx, ctx.tenantId, recipientIds, 'task_assigned', `task:${task.id}:assigned:${assigneeId ?? 'none'}`, { taskId: task.id });
      return { view: await this.changeView(tx, ctx.userId, task, [], now), jobs: notificationJobs };
    });
    await this.notifications.dispatchAfterCommit(ctx.tenantId, result.jobs);
    return result.view;
  }

  get(ctx: AuthContext, access: Access, taskId: string): Promise<TaskView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const task = await this.tasks.visible(tx, access, taskId);
      return this.view(tx, ctx.userId, task, this.clock.now());
    });
  }

  /**
   * Editors (the creator and the assignee) change any field. Changing the assignee needs tasks:assign covering
   * the new assignee (yourself at any scope), and either being an editor or tasks:assign covering the current
   * owner. A status change puts the task at the end of the new column.
   */
  async update(ctx: AuthContext, access: Access, taskId: string, input: UpdateTaskInput, meta: RequestMeta, key?: string): Promise<TaskChangeView> {
    requireSomeField(input, [...EDIT_FIELDS, 'assigneeId']);
    const title = input.title === undefined ? undefined : checked('title', checkTitle(input.title));
    const description = input.description === undefined ? undefined : checked('description', checkDescription(input.description));
    const result = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      if (input.statusId !== undefined) {
        await this.repo.lockColumn(tx, input.statusId);
      }
      const task = await this.tasks.visible(tx, access, taskId, true);
      const receipt = retryReceipt(key, input);
      if (receipt && await this.repo.hasReceipt(tx, ctx.userId, task.id, 'task.updated', receipt)) {
        return { view: await this.changeView(tx, ctx.userId, task, [], now), jobs: [] };
      }
      assertVersion(task, input.version);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      const editor = isEditor(access, task);
      if (!editor && EDIT_FIELDS.some((field) => input[field] !== undefined)) {
        throw new TaskNotEditableError();
      }
      const before = taskFields(task);
      const after = { ...before };
      if (title !== undefined) {
        after.title = title;
      }
      if (description !== undefined) {
        after.description = description;
      }
      if (input.priority !== undefined) {
        after.priority = input.priority;
      }
      if (input.startAt !== undefined) {
        after.startAt = toDate(input.startAt);
      }
      if (input.dueAt !== undefined) {
        after.dueAt = toDate(input.dueAt);
      }
      if (input.recurrenceRule !== undefined) {
        const recurrence = await this.checkRecurrence(tx, ctx.tenantId, ctx.userId, task.parentId, input.recurrenceRule, after.dueAt ?? after.startAt ?? task.createdAt);
        after.recurrenceRule = recurrence?.rule ?? null;
        after.recurrenceTimeZone = recurrence?.timeZone ?? null;
      }
      if (!datesInOrder(after.startAt, after.dueAt)) {
        throw invalidField(input.dueAt !== undefined ? 'dueAt' : 'startAt', 'Choose a due time at or after the start time.');
      }
      if (input.assigneeId !== undefined && input.assigneeId !== task.assigneeId) {
        await this.assertReassign(tx, access, task, editor, input.assigneeId);
        after.assigneeId = input.assigneeId;
      }
      if (input.statusId !== undefined && input.statusId !== task.statusId) {
        const status = await this.liveStatus(tx, input.statusId);
        after.statusId = status.id;
        after.sortOrder = sortKeyBetween(await this.repo.lastKey(tx, status.id, task.id), null)!;
        after.completedAt = completedAtAfter(task.status.category, status.category, task.completedAt, now);
      }
      const changes = fieldChanges(before, after);
      if (changes.length === 0) {
        if (receipt) await auditTask(tx, { tenantId: ctx.tenantId, actorId: ctx.userId, action: 'task.updated', taskId: task.id, before, after, changes, meta, extra: receipt });
        return { view: await this.changeView(tx, ctx.userId, task, [], now), jobs: [] as import('../notifications/notification-delivery.js').DeliveryJob[] };
      }
      const updated = await this.apply(tx, task, changeData(changes, after));
      if (updated.assigneeId !== null && updated.assigneeId !== task.assigneeId) {
        await this.repo.addWatcher(tx, { tenantId: ctx.tenantId, taskId: task.id, userId: updated.assigneeId, createdAt: now });
      }
      await this.record(tx, ctx, task.id, updateActivities(changes), now);
      await auditTask(tx, { tenantId: ctx.tenantId, actorId: ctx.userId, action: 'task.updated', taskId: task.id, before, after: taskFields(updated), changes, meta, extra: receipt });
      const jobs: import('../notifications/notification-delivery.js').DeliveryJob[] = [];
      if (updated.assigneeId !== null && updated.assigneeId !== task.assigneeId && updated.assigneeId !== ctx.userId) {
        jobs.push(...(await this.createTaskNotifications(tx, ctx.tenantId, [updated.assigneeId], 'task_assigned', `task:${task.id}:assigned:${updated.assigneeId}`, { taskId: task.id })));
      }
      if (task.status.category !== 'DONE' && updated.status.category === 'DONE') {
        jobs.push(...(await this.createTaskNotifications(tx, ctx.tenantId, await this.watcherRecipients(tx, task.id, ctx.userId), 'task_completed', `task:${task.id}:completed:${updated.version}`, { taskId: task.id })));
      }
      const view = await this.changeView(tx, ctx.userId, updated, await this.completionWarnings(tx, updated, task.status.category), now);
      return { view, jobs };
    });
    await this.notifications.dispatchAfterCommit(ctx.tenantId, result.jobs);
    return result.view;
  }

  /**
   * Places the task in a column after a neighbour (or at the top), under the column lock. The new key goes
   * halfway between the neighbours; when they are too close, the column is renumbered first in the same
   * transaction (docs/DECISIONS.md, "Kanban ordering").
   */
  async move(ctx: AuthContext, access: Access, taskId: string, input: MoveTaskInput, meta: RequestMeta, moveKey?: string): Promise<TaskChangeView> {
    const afterTaskId = input.afterTaskId ?? null;
    if (afterTaskId === taskId) {
      throw invalidField('afterTaskId', 'Choose another task to place it after.');
    }
    const result = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      await this.repo.lockColumn(tx, input.statusId);
      const receipt = retryReceipt(moveKey, input);
      if (receipt) {
        const current = await this.tasks.visible(tx, access, taskId, true);
        if (await this.repo.hasReceipt(tx, ctx.userId, current.id, 'task.moved', receipt)) {
          return { view: await this.changeView(tx, ctx.userId, current, [], now), jobs: [] };
        }
      }
      const task = await this.tasks.forChange(tx, access, taskId, input.version, 'live');
      const status = input.statusId === task.statusId ? { id: task.statusId, category: task.status.category } : await this.liveStatus(tx, input.statusId);
      let previous: number | null = null;
      if (afterTaskId !== null) {
        const neighbour = await this.repo.neighbour(tx, afterTaskId, status.id);
        const neighbourTask = neighbour ? await this.repo.findTask(tx, afterTaskId) : null;
        if (!neighbour || !neighbourTask || !(await this.tasks.canSee(tx, access, neighbourTask))) {
          throw invalidField('afterTaskId', 'Choose a live task you can see in the target status.');
        }
        previous = neighbour.sortOrder;
      }
      let key = sortKeyBetween(previous, await this.repo.nextKey(tx, status.id, previous, task.id));
      if (key === null) {
        const keys = await this.repo.rebalanceColumn(tx, status.id, task.id, SORT_KEY_STEP);
        previous = afterTaskId === null ? null : keys.get(afterTaskId)!;
        key = sortKeyBetween(previous, await this.repo.nextKey(tx, status.id, previous, task.id))!;
      }
      const before = taskFields(task);
      const after = { ...before, statusId: status.id, sortOrder: key, completedAt: completedAtAfter(task.status.category, status.category, task.completedAt, now) };
      const changes = fieldChanges(before, after);
      const updated = await this.apply(tx, task, { statusId: after.statusId, sortOrder: key, completedAt: after.completedAt });
      await this.record(tx, ctx, task.id, [{ type: 'MOVED', changes }], now);
      await auditTask(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        action: 'task.moved',
        taskId: task.id,
        before,
        after: taskFields(updated),
        changes,
        meta,
        extra: { afterTaskId, ...receipt },
      });
      const view = await this.changeView(tx, ctx.userId, updated, await this.completionWarnings(tx, updated, task.status.category), now);
      const jobs = task.status.category !== 'DONE' && updated.status.category === 'DONE'
        ? await this.createTaskNotifications(tx, ctx.tenantId, await this.watcherRecipients(tx, task.id, ctx.userId), 'task_completed', `task:${task.id}:completed:${updated.version}`, { taskId: task.id })
        : [];
      return { view, jobs };
    });
    await this.notifications.dispatchAfterCommit(ctx.tenantId, result.jobs);
    return result.view;
  }

  /** Soft delete. Archiving a top-level task archives its live subtasks in the same transaction, with the same time. */
  archive(ctx: AuthContext, access: Access, taskId: string, version: number, meta: RequestMeta): Promise<TaskChangeView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      const task = await this.tasks.forChange(tx, access, taskId, version, 'live');
      const subtasks = task.parentId === null ? await this.repo.lockLiveSubtasks(tx, task.id) : [];
      let archived = task;
      for (const target of [task, ...subtasks]) {
        const updated = await this.apply(tx, target, { deletedAt: now });
        const changes = fieldChanges(taskFields(target), taskFields(updated));
        await this.record(tx, ctx, target.id, [{ type: 'ARCHIVED', changes }], now);
        await auditTask(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          action: 'task.archived',
          taskId: target.id,
          before: taskFields(target),
          after: taskFields(updated),
          changes,
          meta,
          extra: target.id === task.id ? { subtasksArchived: subtasks.length } : { archivedWithTaskId: task.id },
        });
        if (target.id === task.id) {
          archived = updated;
        }
      }
      return this.changeView(tx, ctx.userId, archived, [], now);
    });
  }

  /**
   * Brings an archived task back at the end of its column. A top-level task brings back the subtasks archived
   * with it (same archive time); a subtask needs its parent live and under the subtask limit.
   */
  restore(ctx: AuthContext, access: Access, taskId: string, version: number, meta: RequestMeta): Promise<TaskChangeView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      const peek = await this.tasks.visible(tx, access, taskId);
      const peekSubtasks = peek.deletedAt !== null && peek.parentId === null ? await this.repo.archivedWith(tx, peek.id, peek.deletedAt) : [];
      const columns = [...new Set([peek.statusId, ...peekSubtasks.map((subtask) => subtask.statusId)])].sort();
      for (const column of columns) {
        await this.repo.lockColumn(tx, column);
      }
      const task = await this.tasks.forChange(tx, access, taskId, version, 'archived');
      if (task.parentId !== null) {
        if (!(await this.repo.lockParent(tx, task.parentId))) {
          throw new ParentArchivedError();
        }
        if ((await this.repo.countLiveSubtasks(tx, task.parentId)) >= MAX_SUBTASKS) {
          throw new SubtaskLimitError(MAX_SUBTASKS);
        }
      }
      const archivedAt = task.deletedAt!.getTime();
      const subtasks =
        task.parentId === null
          ? (await this.repo.lockTasks(tx, (await this.repo.archivedWith(tx, task.id, task.deletedAt!)).map((subtask) => subtask.id))).filter(
              (subtask) => subtask.deletedAt?.getTime() === archivedAt,
            )
          : [];
      if (task.statusId !== peek.statusId || subtasks.some((subtask) => !columns.includes(subtask.statusId))) {
        throw new TaskVersionConflictError(task.version);
      }
      let restored = task;
      for (const target of [task, ...subtasks]) {
        await this.liveStatus(tx, target.statusId);
        const sortOrder = sortKeyBetween(await this.repo.lastKey(tx, target.statusId, null), null)!;
        const updated = await this.apply(tx, target, { deletedAt: null, sortOrder });
        const changes = fieldChanges(taskFields(target), taskFields(updated));
        await this.record(tx, ctx, target.id, [{ type: 'RESTORED', changes }], now);
        await auditTask(tx, {
          tenantId: ctx.tenantId,
          actorId: ctx.userId,
          action: 'task.restored',
          taskId: target.id,
          before: taskFields(target),
          after: taskFields(updated),
          changes,
          meta,
          extra: target.id === task.id ? { subtasksRestored: subtasks.length } : { restoredWithTaskId: task.id },
        });
        if (target.id === task.id) {
          restored = updated;
        }
      }
      return this.changeView(tx, ctx.userId, restored, [], now);
    });
  }

  // ------------------------------------------------------------ helpers

  private async createTaskNotifications(tx: TenantTransaction, tenantId: string, userIds: readonly string[], type: string, dedupeKey: string, payload: import('../generated/prisma/client.js').Prisma.InputJsonObject): Promise<import('../notifications/notification-delivery.js').DeliveryJob[]> {
    if (userIds.length === 0) return [];
    const recipients = await tx.user.findMany({ where: { tenantId, id: { in: [...userIds] }, status: 'ACTIVE' }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
    return this.notifications.create(tx, { tenantId, recipients: recipients.map((recipient) => ({ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs })), type, payload, dedupeKey });
  }

  private async watcherRecipients(tx: TenantTransaction, taskId: string, actorId: string): Promise<string[]> {
    const watchers = await tx.taskWatcher.findMany({ where: { taskId, userId: { not: actorId }, user: { status: 'ACTIVE' } }, select: { userId: true } });
    return watchers.map(({ userId }) => userId);
  }

  private async checkRecurrence(tx: TenantTransaction, tenantId: string, creatorId: string, parentId: string | null, rule: string | null, firstAt: Date): Promise<{ rule: string; timeZone: string } | null> {
    if (rule === null) {
      return null;
    }
    if (parentId !== null) {
      throw invalidField('recurrenceRule', 'Subtasks cannot recur.');
    }
    const timeZone = await this.repo.userTimezone(tx, creatorId);
    try {
      const normalized = rule.trim().replace(/^RRULE:/i, '');
      recurrenceStart(normalized, timeZone, firstAt);
      return { rule: normalized, timeZone };
    } catch (error) {
      if (error instanceof RecurrenceRuleError) {
        throw invalidField('recurrenceRule', error.message);
      }
      throw error;
    }
  }

  private async checkDailyLimit(tx: TenantTransaction, userId: string, now: Date): Promise<void> {
    const timezone = await this.repo.userTimezone(tx, userId);
    const today = localDate(now, timezone);
    if ((await this.repo.countCreatedSince(tx, userId, zonedInstant(today, 0, timezone))) >= MAX_TASKS_PER_DAY) {
      const tomorrow = zonedInstant(addDays(today, 1), 0, timezone);
      throw new TaskDailyLimitError(MAX_TASKS_PER_DAY, Math.ceil((tomorrow.getTime() - now.getTime()) / 1000));
    }
  }

  /** The given live status, or the first live TODO status, held FOR SHARE so it cannot be deactivated meanwhile. */
  private async statusFor(tx: TenantTransaction, statusId: string | undefined): Promise<{ id: string; category: TaskStatusCategory }> {
    if (statusId !== undefined) {
      return this.liveStatus(tx, statusId);
    }
    const fallback = await this.repo.defaultStatus(tx);
    const status = fallback ? await this.repo.shareLiveStatus(tx, fallback.id) : null;
    if (!status) {
      throw invalidField('statusId', 'Choose a status. The board has no active TODO status.');
    }
    return status;
  }

  private async liveStatus(tx: TenantTransaction, statusId: string): Promise<{ id: string; category: TaskStatusCategory }> {
    const status = await this.repo.shareLiveStatus(tx, statusId);
    if (!status) {
      throw invalidField('statusId', 'Choose an active status.');
    }
    return status;
  }

  /** Someone other than the actor as assignee: tasks:assign covering them, and an active user. */
  private async assertAssignable(tx: TenantTransaction, access: Access, userId: string): Promise<void> {
    if (!access.has('tasks:assign')) {
      throw new PermissionDeniedError('Assigning a task to someone else needs tasks:assign.');
    }
    if (!(await this.scope.covers(tx, access, 'tasks:assign', userId))) {
      throw new OutOfScopeError('You can only assign tasks to people in your scope.');
    }
    if ((await this.repo.shareUser(tx, userId)) !== 'ACTIVE') {
      throw invalidField('assigneeId', 'Choose an active user.');
    }
  }

  private async assertReassign(tx: TenantTransaction, access: Access, task: TaskRecord, editor: boolean, assigneeId: string | null): Promise<void> {
    if (!access.has('tasks:assign')) {
      throw new PermissionDeniedError('Changing the assignee needs tasks:assign.');
    }
    if (!editor && !(await this.scope.covers(tx, access, 'tasks:assign', ownerOf(task)))) {
      throw new TaskNotEditableError();
    }
    if (assigneeId === null) {
      return;
    }
    if (assigneeId === access.userId) {
      return;
    }
    await this.assertAssignable(tx, access, assigneeId);
  }

  /** The parent of a new subtask: live, visible to the actor, top-level, and under the subtask limit. Locked until the transaction ends. */
  private async checkParent(tx: TenantTransaction, access: Access, parentId: string): Promise<void> {
    const parent = await this.repo.lockParent(tx, parentId);
    const record = parent ? await this.repo.findTask(tx, parentId) : null;
    if (!parent || !record || !(await this.tasks.canSee(tx, access, record))) {
      throw invalidField('parentId', 'Choose a live task you can see.');
    }
    if (parent.parentId !== null) {
      throw invalidField('parentId', 'A subtask cannot have subtasks. Choose a top-level task.');
    }
    if ((await this.repo.countLiveSubtasks(tx, parentId)) >= MAX_SUBTASKS) {
      throw new SubtaskLimitError(MAX_SUBTASKS);
    }
  }

  private async apply(tx: TenantTransaction, task: TaskRecord, data: TaskChange): Promise<TaskRecord> {
    const updated = await this.repo.updateTask(tx, task.id, task.version, data);
    if (!updated) {
      throw new TaskVersionConflictError((await this.repo.findTask(tx, task.id))?.version ?? task.version);
    }
    return updated;
  }

  private record(tx: TenantTransaction, ctx: AuthContext, taskId: string, rows: readonly { type: TaskActivityType; changes: readonly FieldChange[] }[], now: Date): Promise<void> {
    return this.repo.insertActivities(
      tx,
      rows.map((row) => ({ tenantId: ctx.tenantId, taskId, actorId: ctx.userId, type: row.type, data: { changes: changesJson(row.changes) }, createdAt: now })),
    );
  }

  /** Completing a top-level task with open subtasks is allowed; the response says how many are still open. */
  private async completionWarnings(tx: TenantTransaction, task: TaskRecord, fromCategory: TaskStatusCategory): Promise<TaskWarning[]> {
    if (task.status.category !== 'DONE' || fromCategory === 'DONE' || task.parentId !== null) {
      return [];
    }
    const openSubtaskCount = await this.repo.countOpenSubtasks(tx, task.id);
    if (openSubtaskCount === 0) {
      return [];
    }
    this.logger.log(`Task ${task.id} completed with ${openSubtaskCount} open subtask(s)`);
    return [{ code: 'open-subtasks', openSubtaskCount }];
  }

  private async view(tx: TenantTransaction, viewerId: string, task: TaskRecord, now: Date): Promise<TaskView> {
    return taskView(
      task,
      {
        ...await this.repo.taskPeople(tx, task.id),
        subtaskCount: await this.repo.countLiveSubtasks(tx, task.id),
        openSubtaskCount: await this.repo.countOpenSubtasks(tx, task.id),
        watching: await this.repo.isWatching(tx, task.id, viewerId),
      },
      now,
    );
  }

  private async changeView(tx: TenantTransaction, viewerId: string, task: TaskRecord, warnings: TaskWarning[], now: Date): Promise<TaskChangeView> {
    return { ...(await this.view(tx, viewerId, task, now)), warnings };
  }
}

function checked<T>(field: string, result: { value: T } | { problem: string }): T {
  if ('problem' in result) {
    throw invalidField(field, result.problem);
  }
  return result.value;
}

function toDate(value: string | null | undefined): Date | null {
  return value === null || value === undefined ? null : new Date(value);
}

/** Only the fields that changed, from the new values. */
function changeData(changes: readonly FieldChange[], after: ReturnType<typeof taskFields>): TaskChange {
  const data: TaskChange = {};
  for (const { field } of changes) {
    switch (field) {
      case 'title':
        data.title = after.title;
        break;
      case 'description':
        data.description = after.description;
        break;
      case 'statusId':
        data.statusId = after.statusId;
        break;
      case 'priority':
        data.priority = after.priority as TaskChange['priority'];
        break;
      case 'assigneeId':
        data.assigneeId = after.assigneeId;
        break;
      case 'startAt':
        data.startAt = after.startAt;
        break;
      case 'dueAt':
        data.dueAt = after.dueAt;
        break;
      case 'completedAt':
        data.completedAt = after.completedAt;
        break;
      case 'recurrenceRule':
        data.recurrenceRule = after.recurrenceRule;
        break;
      case 'recurrenceTimeZone':
        data.recurrenceTimeZone = after.recurrenceTimeZone;
        break;
      case 'recurrenceSourceId':
        data.recurrenceSourceId = after.recurrenceSourceId;
        break;
      case 'recurrenceDate':
        data.recurrenceDate = after.recurrenceDate;
        break;
      case 'sortOrder':
        data.sortOrder = after.sortOrder;
        break;
    }
  }
  return data;
}

function retryReceipt(key: string | undefined, input: UpdateTaskInput | MoveTaskInput) {
  if (key === undefined) return undefined;
  if (!isUUID(key)) throw invalidField('Idempotency-Key', 'Use a UUID for the idempotency key.');
  const retryKey = key.toLowerCase();
  const retryDigest = createHash('sha256').update(retryKey).update(JSON.stringify(input, Object.keys(input).sort())).digest('hex');
  return { retryKey, retryDigest };
}
