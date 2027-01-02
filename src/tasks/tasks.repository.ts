import { TaskRetryConflictError } from './tasks.errors.js';
import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma, type TaskActivityType, type TaskPriority, type TaskStatusCategory } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { UserReach } from '../rbac/scope.service.js';

const STATUS_SELECT = { id: true, name: true, category: true, sortOrder: true, deletedAt: true, createdAt: true, updatedAt: true } satisfies Prisma.TaskStatusSelect;

export type StatusRecord = Prisma.TaskStatusGetPayload<{ select: typeof STATUS_SELECT }>;

const TASK_SELECT = {
  id: true,
  title: true,
  description: true,
  statusId: true,
  priority: true,
  assigneeId: true,
  creatorId: true,
  parentId: true,
  startAt: true,
  dueAt: true,
  completedAt: true,
  recurrenceRule: true,
  recurrenceTimeZone: true,
  recurrenceSourceId: true,
  recurrenceDate: true,
  lastReminderLocalDate: true,
  sortOrder: true,
  version: true,
  deletedAt: true,
  createdAt: true,
  updatedAt: true,
  status: { select: { id: true, name: true, category: true } },
} satisfies Prisma.TaskSelect;

export type TaskRecord = Prisma.TaskGetPayload<{ select: typeof TASK_SELECT }>;

/** A task in a list or board: no description. */
export interface TaskSummaryRow extends TaskPeople {
  id: string;
  title: string;
  statusId: string;
  statusName: string;
  category: TaskStatusCategory;
  priority: TaskPriority;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  startAt: Date | null;
  dueAt: Date | null;
  completedAt: Date | null;
  recurrenceRule: string | null;
  recurrenceTimeZone: string | null;
  recurrenceSourceId: string | null;
  recurrenceDate: Date | null;
  lastReminderLocalDate: Date | null;
  sortOrder: number;
  version: number;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface NewTask {
  id: string;
  tenantId: string;
  title: string;
  description: string | null;
  statusId: string;
  priority: TaskPriority;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  startAt: Date | null;
  dueAt: Date | null;
  completedAt: Date | null;
  recurrenceRule?: string | null;
  recurrenceTimeZone?: string | null;
  recurrenceSourceId?: string | null;
  recurrenceDate?: Date | null;
  lastReminderLocalDate?: Date | null;
  sortOrder: number;
  createdAt: Date;
}

export interface TaskChange {
  title?: string;
  description?: string | null;
  statusId?: string;
  priority?: TaskPriority;
  assigneeId?: string | null;
  startAt?: Date | null;
  dueAt?: Date | null;
  completedAt?: Date | null;
  recurrenceRule?: string | null;
  recurrenceTimeZone?: string | null;
  recurrenceSourceId?: string | null;
  recurrenceDate?: Date | null;
  lastReminderLocalDate?: Date | null;
  sortOrder?: number;
  deletedAt?: Date | null;
}

export type ArchivedFilter = 'exclude' | 'include' | 'only';

/** Filters shared by the list and the board. Every query also applies the viewer's visibility. */
export interface TaskFilter {
  viewerId: string;
  /** Whose tasks the viewer's tasks:read reaches (by assignee, or creator when unassigned). */
  reach: UserReach;
  statusId?: string;
  category?: TaskStatusCategory;
  assigneeId?: string;
  creatorId?: string;
  priority?: TaskPriority;
  dueFrom?: Date;
  dueTo?: Date;
  /** With `now`: true keeps only overdue tasks, false only tasks that are not. */
  overdue?: boolean;
  now: Date;
  hasParent?: boolean;
  parentId?: string;
  watching?: boolean;
  /** An ILIKE pattern, already escaped. */
  titlePattern?: string;
  archived: ArchivedFilter;
}

export type TaskSortKey = 'createdAt' | 'dueAt' | 'priority';

export interface TaskSort {
  key: TaskSortKey;
  descending: boolean;
}

/** Position after the last row of the previous page, for the sort in use. */
export type TaskListCursor =
  | { key: 'createdAt'; createdAt: Date; id: string }
  | { key: 'priority'; priority: TaskPriority; id: string }
  | { key: 'dueAt'; dueAt: Date | null; id: string };

export interface BoardCursor {
  sortOrder: number;
  id: string;
}

export interface ActivityRow {
  actor: { name: string } | null;
  id: string;
  type: TaskActivityType;
  actorId: string | null;
  data: Prisma.JsonValue;
  createdAt: Date;
}

export interface NewActivity {
  tenantId: string;
  taskId: string;
  actorId: string;
  type: TaskActivityType;
  data: Prisma.InputJsonObject;
  createdAt: Date;
}

export interface AttachmentRowMin {
  id: string;
  taskId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  objectKey: string;
  uploadedById: string;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface CommentRow {
  id: string;
  taskId: string;
  authorId: string;
  body: string;
  mentionedUserIds: string[];
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface AttachmentRow {
  id: string;
  taskId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  objectKey: string;
  uploadedById: string;
  deletedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface TaskPeople {
  assigneeName: string | null;
  assignedByName: string | null;
  automaticAssignment: boolean;
}

// Resolve only the people attached to visible tasks, including inactive accounts.
// Match the recorded destination to disambiguate changes with identical timestamps.
const PEOPLE_COLUMNS = Prisma.sql`
  recipient.name AS "assigneeName", assigned.name AS "assignedByName",
  COALESCE(assigned.automatic, false) AS "automaticAssignment"`;
const PEOPLE_JOINS = Prisma.sql`
  LEFT JOIN users recipient ON recipient.id = t."assigneeId" AND recipient."tenantId" = t."tenantId"
  LEFT JOIN LATERAL (
    SELECT actor.name, a."actorId" IS NULL AS automatic
    FROM task_activities a
    LEFT JOIN users actor ON actor.id = a."actorId" AND actor."tenantId" = a."tenantId"
    WHERE a."tenantId" = t."tenantId" AND a."taskId" = t.id AND t."assigneeId" IS NOT NULL
      AND a.type IN ('ASSIGNED', 'CREATED')
      AND (a.type = 'CREATED' OR a.data->'changes' @> jsonb_build_array(jsonb_build_object('field', 'assigneeId', 'to', t."assigneeId"::text)))
    ORDER BY a."createdAt" DESC, (a.type = 'ASSIGNED') DESC, a.id DESC LIMIT 1
  ) assigned ON true`;

const SUMMARY_COLUMNS = Prisma.sql`
  ${PEOPLE_COLUMNS},
  t.id::text AS id, t.title, t."statusId"::text AS "statusId", s.name AS "statusName", s.category::text AS category,
  t.priority::text AS priority, t."assigneeId"::text AS "assigneeId", t."creatorId"::text AS "creatorId", t."parentId"::text AS "parentId",
  t."startAt", t."dueAt", t."completedAt", t."recurrenceRule", t."recurrenceTimeZone", t."recurrenceSourceId", t."recurrenceDate", t."lastReminderLocalDate", t."sortOrder", t.version, t."deletedAt", t."createdAt", t."updatedAt"`;

/** Prisma access for tasks, statuses, watchers, and activity (deliverable 9a). Every method runs inside withTenant. */
@Injectable()
export class TasksRepository {
  async taskPeople(tx: TenantTransaction, id: string): Promise<TaskPeople> {
    const [people] = await tx.$queryRaw<TaskPeople[]>`
      SELECT ${PEOPLE_COLUMNS} FROM tasks t ${PEOPLE_JOINS} WHERE t.id = ${id}::uuid`;
    return people;
  }

  // Caller holds the task row lock, including while recording a first delivery.
  async hasReceipt(tx: TenantTransaction, actorId: string, taskId: string, action: string, receipt: { retryKey: string; retryDigest: string }): Promise<boolean> {
    const row = await tx.auditLog.findFirst({
      where: { actorId, entityType: 'Task', entityId: taskId, action, after: { path: ['retryKey'], equals: receipt.retryKey } },
      select: { after: true },
    });
    if (!row) return false;
    if ((row.after as { retryDigest: string }).retryDigest !== receipt.retryDigest) throw new TaskRetryConflictError();
    return true;
  }

  // ------------------------------------------------------------ statuses

  listStatuses(tx: TenantTransaction, includeInactive: boolean): Promise<StatusRecord[]> {
    return tx.taskStatus.findMany({
      where: includeInactive ? {} : { deletedAt: null },
      orderBy: [{ deletedAt: { sort: 'desc', nulls: 'first' } }, { sortOrder: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      select: STATUS_SELECT,
    });
  }

  findStatus(tx: TenantTransaction, id: string): Promise<StatusRecord | null> {
    return tx.taskStatus.findUnique({ where: { id }, select: STATUS_SELECT });
  }

  /** Serializes status changes in a tenant, so the TODO and DONE rule and the positions cannot race. */
  async lockStatuses(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-statuses:${tenantId}`}, 0))`;
  }

  /** A live status, held FOR SHARE until the transaction ends so it cannot be deactivated under a task that uses it. */
  async shareLiveStatus(tx: TenantTransaction, id: string): Promise<{ id: string; category: TaskStatusCategory } | null> {
    const [row] = await tx.$queryRaw<{ id: string; category: TaskStatusCategory }[]>`
      SELECT id::text AS id, category::text AS category FROM task_statuses WHERE id = ${id}::uuid AND "deletedAt" IS NULL FOR SHARE`;
    return row ?? null;
  }

  async lockStatus(tx: TenantTransaction, id: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM task_statuses WHERE id = ${id}::uuid FOR UPDATE`;
  }

  /** The tenant's first live TODO status by position: where a task goes when no status is given. */
  defaultStatus(tx: TenantTransaction): Promise<{ id: string } | null> {
    return tx.taskStatus.findFirst({ where: { deletedAt: null, category: 'TODO' }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true } });
  }

  async statusNameTaken(tx: TenantTransaction, name: string, exceptId?: string): Promise<boolean> {
    const row = await tx.taskStatus.findFirst({
      where: { deletedAt: null, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return row !== null;
  }

  createStatus(tx: TenantTransaction, data: { tenantId: string; name: string; category: TaskStatusCategory; sortOrder: number }): Promise<StatusRecord> {
    return tx.taskStatus.create({ data, select: STATUS_SELECT });
  }

  updateStatus(tx: TenantTransaction, id: string, data: { name?: string; category?: TaskStatusCategory; deletedAt?: Date }): Promise<StatusRecord> {
    return tx.taskStatus.update({ where: { id }, data, select: STATUS_SELECT });
  }

  /** Gives the live statuses positions 0, 1, 2, ... in the order given. */
  async setPositions(tx: TenantTransaction, orderedIds: readonly string[]): Promise<void> {
    if (orderedIds.length === 0) {
      return;
    }
    await tx.$executeRaw`
      UPDATE task_statuses s SET "sortOrder" = o.position - 1, "updatedAt" = now()
      FROM unnest(${[...orderedIds]}::uuid[]) WITH ORDINALITY AS o(id, position)
      WHERE s.id = o.id AND s."sortOrder" <> o.position - 1`;
  }

  /** Tasks that use a status: live ones, and archived ones (which come back to it when restored). */
  async tasksUsingStatus(tx: TenantTransaction, statusId: string): Promise<{ live: number; archived: number }> {
    const live = await tx.task.count({ where: { statusId, deletedAt: null } });
    const archived = await tx.task.count({ where: { statusId, deletedAt: { not: null } } });
    return { live, archived };
  }

  // ------------------------------------------------------------ tasks

  findTask(tx: TenantTransaction, id: string): Promise<TaskRecord | null> {
    return tx.task.findUnique({ where: { id }, select: TASK_SELECT });
  }

  /** The task, locked FOR UPDATE until the transaction ends, so one change at a time passes the version check. */
  async lockTask(tx: TenantTransaction, id: string): Promise<TaskRecord | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM tasks WHERE id = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : this.findTask(tx, id);
  }

  /**
   * Serializes changes to the order of one status column: every insert into the column, move, restore, and
   * rebalance takes it before any task row lock, so a rebalance never waits on a task that waits on it.
   */
  async lockColumn(tx: TenantTransaction, statusId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-column:${statusId}`}, 0))`;
  }

  /** Serializes one user's task creations, so the daily limit cannot be passed by concurrent requests. */
  async lockCreator(tx: TenantTransaction, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-creator:${userId}`}, 0))`;
  }

  /** Every task the user created from `since` on, archived ones and subtasks included. */
  countCreatedSince(tx: TenantTransaction, creatorId: string, since: Date): Promise<number> {
    return tx.task.count({ where: { creatorId, createdAt: { gte: since } } });
  }

  /** The user's own timezone, else their live site's, else the tenant's. */
  async userTimezone(tx: TenantTransaction, userId: string): Promise<string> {
    const [row] = await tx.$queryRaw<{ timezone: string }[]>`
      SELECT COALESCE(u.timezone, s.timezone, t.timezone) AS timezone
      FROM users u JOIN tenants t ON t.id = u."tenantId" LEFT JOIN sites s ON s.id = u."siteId" AND s."deletedAt" IS NULL
      WHERE u.id = ${userId}::uuid`;
    return row?.timezone ?? 'UTC';
  }

  /** The user's status, with the row held FOR SHARE so a deactivation waits until the transaction ends. Null if unknown. */
  async shareUser(tx: TenantTransaction, userId: string): Promise<string | null> {
    const [row] = await tx.$queryRaw<{ status: string }[]>`SELECT status::text AS status FROM users WHERE id = ${userId}::uuid FOR SHARE`;
    return row?.status ?? null;
  }

  /**
   * The parent of a new subtask, locked FOR NO KEY UPDATE so concurrent subtask creations count one at a time
   * (a referencing insert's KEY SHARE lock does not conflict with it). Null if missing or archived.
   */
  async lockParent(tx: TenantTransaction, id: string): Promise<{ id: string; parentId: string | null } | null> {
    const [row] = await tx.$queryRaw<{ id: string; parentId: string | null }[]>`
      SELECT id::text AS id, "parentId"::text AS "parentId" FROM tasks WHERE id = ${id}::uuid AND "deletedAt" IS NULL FOR NO KEY UPDATE`;
    return row ?? null;
  }

  countLiveSubtasks(tx: TenantTransaction, parentId: string): Promise<number> {
    return tx.task.count({ where: { parentId, deletedAt: null } });
  }

  /** Live subtasks not in a DONE status. */
  countOpenSubtasks(tx: TenantTransaction, parentId: string): Promise<number> {
    return tx.task.count({ where: { parentId, deletedAt: null, status: { category: { not: 'DONE' } } } });
  }

  /** Live subtasks, locked FOR UPDATE in id order. */
  async lockLiveSubtasks(tx: TenantTransaction, parentId: string): Promise<TaskRecord[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM tasks WHERE "parentId" = ${parentId}::uuid AND "deletedAt" IS NULL ORDER BY id FOR UPDATE`;
    return this.findTasks(tx, rows.map((row) => row.id));
  }

  /** The subtasks archived in the same change as their parent (same deletedAt), in id order. Not locked. */
  async archivedWith(tx: TenantTransaction, parentId: string, deletedAt: Date): Promise<TaskRecord[]> {
    const rows = await tx.task.findMany({ where: { parentId, deletedAt }, orderBy: { id: 'asc' }, select: { id: true } });
    return this.findTasks(tx, rows.map((row) => row.id));
  }

  async lockTasks(tx: TenantTransaction, ids: readonly string[]): Promise<TaskRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM tasks WHERE id = ANY(${[...ids]}::uuid[]) ORDER BY id FOR UPDATE`;
    return this.findTasks(tx, rows.map((row) => row.id));
  }

  private async findTasks(tx: TenantTransaction, ids: readonly string[]): Promise<TaskRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    return tx.task.findMany({ where: { id: { in: [...ids] } }, orderBy: { id: 'asc' }, select: TASK_SELECT });
  }

  createTask(tx: TenantTransaction, data: NewTask): Promise<TaskRecord> {
    return tx.task.create({ data, select: TASK_SELECT });
  }

  /** Applies a change and adds 1 to the version. Returns null if the version moved (the caller holds the row lock, so only as a backstop). */
  async updateTask(tx: TenantTransaction, id: string, version: number, data: TaskChange): Promise<TaskRecord | null> {
    const { count } = await tx.task.updateMany({ where: { id, version }, data: { ...data, version: { increment: 1 } } });
    return count === 0 ? null : this.findTask(tx, id);
  }

  // ------------------------------------------------------------ board keys (callers hold lockColumn)

  async lastKey(tx: TenantTransaction, statusId: string, exceptId: string | null): Promise<number | null> {
    const [row] = await tx.$queryRaw<{ key: number | null }[]>`
      SELECT max("sortOrder") AS key FROM tasks
      WHERE "statusId" = ${statusId}::uuid AND "deletedAt" IS NULL AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)`;
    return row?.key ?? null;
  }

  /** The key of the first live task after `key` in the column (or the first one, when key is null). */
  async nextKey(tx: TenantTransaction, statusId: string, key: number | null, exceptId: string | null): Promise<number | null> {
    const [row] = await tx.$queryRaw<{ key: number | null }[]>`
      SELECT min("sortOrder") AS key FROM tasks
      WHERE "statusId" = ${statusId}::uuid AND "deletedAt" IS NULL AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)
        AND (${key}::float8 IS NULL OR "sortOrder" > ${key}::float8)`;
    return row?.key ?? null;
  }

  /**
   * A live task of the column, as a neighbour for a move. Null if it is not live or not in the column. Reads
   * through the column lock, so the key is current.
   */
  async neighbour(tx: TenantTransaction, id: string, statusId: string): Promise<{ id: string; sortOrder: number } | null> {
    return tx.task.findFirst({ where: { id, statusId, deletedAt: null }, select: { id: true, sortOrder: true } });
  }

  /**
   * Renumbers the column's live tasks to STEP, 2 * STEP, ... in their current order, leaving out `exceptId`
   * (the task being placed, which is parked at a negative key if it is in the column). Two statements, through
   * negative keys, so no key is ever held by two rows: the unique index is checked row by row. Each statement
   * repeats the column filter, so a row that left the column or was archived meanwhile is skipped. Returns the
   * new keys by task id.
   */
  async rebalanceColumn(tx: TenantTransaction, statusId: string, exceptId: string | null, step: number): Promise<Map<string, number>> {
    await tx.$executeRaw`
      UPDATE tasks SET "sortOrder" = -0.5
      WHERE id = ${exceptId}::uuid AND "statusId" = ${statusId}::uuid AND "deletedAt" IS NULL`;
    await tx.$executeRaw`
      WITH ordered AS (
        SELECT id, row_number() OVER (ORDER BY "sortOrder", id) AS rank FROM tasks
        WHERE "statusId" = ${statusId}::uuid AND "deletedAt" IS NULL AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)
      )
      UPDATE tasks t SET "sortOrder" = -o.rank
      FROM ordered o
      WHERE t.id = o.id AND t."statusId" = ${statusId}::uuid AND t."deletedAt" IS NULL`;
    const rows = await tx.$queryRaw<{ id: string; key: number }[]>`
      UPDATE tasks SET "sortOrder" = -"sortOrder" * ${step}::float8
      WHERE "statusId" = ${statusId}::uuid AND "deletedAt" IS NULL AND "sortOrder" < 0 AND (${exceptId}::uuid IS NULL OR id <> ${exceptId}::uuid)
      RETURNING id::text AS id, "sortOrder" AS key`;
    return new Map(rows.map((row) => [row.id, row.key]));
  }

  // ------------------------------------------------------------ watchers

  async isWatching(tx: TenantTransaction, taskId: string, userId: string): Promise<boolean> {
    return (await tx.taskWatcher.findUnique({ where: { taskId_userId: { taskId, userId } }, select: { id: true } })) !== null;
  }

  /** Adds the watcher unless they already watch. Returns whether a row was added. */
  async addWatcher(tx: TenantTransaction, data: { tenantId: string; taskId: string; userId: string; createdAt: Date }): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO task_watchers (id, "tenantId", "taskId", "userId", "createdAt", "updatedAt")
      VALUES (${randomUUID()}::uuid, ${data.tenantId}::uuid, ${data.taskId}::uuid, ${data.userId}::uuid, ${data.createdAt}, ${data.createdAt})
      ON CONFLICT ("taskId", "userId") DO NOTHING
      RETURNING id::text AS id`;
    return rows.length > 0;
  }

  async removeWatcher(tx: TenantTransaction, taskId: string, userId: string): Promise<boolean> {
    const { count } = await tx.taskWatcher.deleteMany({ where: { taskId, userId } });
    return count > 0;
  }

  listWatchers(tx: TenantTransaction, taskId: string, limit: number, after: { name: string; id: string } | null) {
    return tx.taskWatcher.findMany({
      where: {
        taskId,
        ...(after ? { OR: [{ user: { name: { gt: after.name } } }, { user: { name: after.name }, userId: { gt: after.id } }] } : {}),
      },
      orderBy: [{ user: { name: 'asc' } }, { userId: 'asc' }],
      take: limit + 1,
      select: { userId: true, createdAt: true, user: { select: { name: true } } },
    });
  }

  // ------------------------------------------------------------ activity

  async insertActivities(tx: TenantTransaction, rows: readonly NewActivity[]): Promise<void> {
    if (rows.length > 0) {
      await tx.taskActivity.createMany({ data: rows.map((row) => ({ ...row, updatedAt: row.createdAt })) });
    }
  }

  /** Newest first. */
  listActivity(tx: TenantTransaction, taskId: string, limit: number, after: { createdAt: Date; id: string } | null): Promise<ActivityRow[]> {
    return tx.taskActivity.findMany({
      where: { taskId, ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: { id: true, type: true, actorId: true, actor: { select: { name: true } }, data: true, createdAt: true },
    });
  }

  // ------------------------------------------------------------ lists and boards

  /** One page of visible tasks matching the filter, in the sort's order with id as the tie-break. */
  listTasks(tx: TenantTransaction, filter: TaskFilter, sort: TaskSort, after: TaskListCursor | null, limit: number): Promise<TaskSummaryRow[]> {
    const conditions = [...filterConditions(filter)];
    if (after) {
      conditions.push(listCursorCondition(sort, after));
    }
    return tx.$queryRaw<TaskSummaryRow[]>`
      SELECT ${SUMMARY_COLUMNS}
      FROM tasks t JOIN task_statuses s ON s.id = t."statusId"
      ${PEOPLE_JOINS}
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY ${listOrder(sort)}
      LIMIT ${limit + 1}`;
  }

  /** One page of a board column: visible tasks in the status, in board order. */
  boardColumn(tx: TenantTransaction, filter: TaskFilter, statusId: string, after: BoardCursor | null, limit: number): Promise<TaskSummaryRow[]> {
    const conditions = [...filterConditions(filter), Prisma.sql`t."statusId" = ${statusId}::uuid`];
    if (after) {
      conditions.push(Prisma.sql`(t."sortOrder", t.id) > (${after.sortOrder}::float8, ${after.id}::uuid)`);
    }
    return tx.$queryRaw<TaskSummaryRow[]>`
      SELECT ${SUMMARY_COLUMNS}
      FROM tasks t JOIN task_statuses s ON s.id = t."statusId"
      ${PEOPLE_JOINS}
      WHERE ${Prisma.join(conditions, ' AND ')}
      ORDER BY t."sortOrder", t.id
      LIMIT ${limit + 1}`;
  }

  // ------------------------------------------------------------ comments (deliverable 9b)

  listComments(tx: TenantTransaction, taskId: string, limit: number, after: { createdAt: Date; id: string } | null): Promise<CommentRow[]> {
    return tx.taskComment.findMany({
      where: { taskId, deletedAt: null, ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: { id: true, taskId: true, authorId: true, body: true, mentionedUserIds: true, deletedAt: true, createdAt: true, updatedAt: true },
    });
  }

  // ------------------------------------------------------------ attachments (deliverable 9b)

  listAttachments(tx: TenantTransaction, taskId: string): Promise<AttachmentRow[]> {
    return tx.taskAttachment.findMany({
      where: { taskId, deletedAt: null },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, taskId: true, fileName: true, contentType: true, sizeBytes: true, objectKey: true, uploadedById: true, deletedAt: true, createdAt: true, updatedAt: true },
    });
  }

  countAttachments(tx: TenantTransaction, taskId: string): Promise<number> {
    return tx.taskAttachment.count({ where: { taskId, deletedAt: null } });
  }

  registerAttachment(tx: TenantTransaction, data: { id: string; tenantId: string; taskId: string; uploadedById: string; fileName: string; contentType: string; sizeBytes: number; objectKey: string; createdAt: Date }): Promise<AttachmentRow> {
    return tx.taskAttachment.create({
      data,
      select: { id: true, taskId: true, fileName: true, contentType: true, sizeBytes: true, objectKey: true, uploadedById: true, deletedAt: true, createdAt: true, updatedAt: true },
    });
  }

  findAttachment(tx: TenantTransaction, id: string): Promise<AttachmentRow | null> {
    return tx.taskAttachment.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, taskId: true, fileName: true, contentType: true, sizeBytes: true, objectKey: true, uploadedById: true, deletedAt: true, createdAt: true, updatedAt: true },
    });
  }

  removeAttachment(tx: TenantTransaction, id: string): Promise<{ id: string; taskId: string }> {
    return tx.taskAttachment.update({
      where: { id },
      data: { deletedAt: new Date() },
      select: { id: true, taskId: true },
    });
  }
}

/** Visibility first: the creator, the assignee, a watcher, or tasks:read reaching the assignee (the creator when unassigned). */
function filterConditions(filter: TaskFilter): Prisma.Sql[] {
  const viewer = filter.viewerId;
  const conditions = [
    Prisma.sql`(t."creatorId" = ${viewer}::uuid OR t."assigneeId" = ${viewer}::uuid
      OR EXISTS (SELECT 1 FROM task_watchers w WHERE w."taskId" = t.id AND w."userId" = ${viewer}::uuid)
      OR ${filter.reach.all}::boolean OR COALESCE(t."assigneeId", t."creatorId") = ANY(${filter.reach.userIds}::uuid[]))`,
  ];
  if (filter.archived === 'exclude') {
    conditions.push(Prisma.sql`t."deletedAt" IS NULL`);
  } else if (filter.archived === 'only') {
    conditions.push(Prisma.sql`t."deletedAt" IS NOT NULL`);
  }
  if (filter.statusId) {
    conditions.push(Prisma.sql`t."statusId" = ${filter.statusId}::uuid`);
  }
  if (filter.category) {
    conditions.push(Prisma.sql`s.category = ${filter.category}::"TaskStatusCategory"`);
  }
  if (filter.assigneeId) {
    conditions.push(Prisma.sql`t."assigneeId" = ${filter.assigneeId}::uuid`);
  }
  if (filter.creatorId) {
    conditions.push(Prisma.sql`t."creatorId" = ${filter.creatorId}::uuid`);
  }
  if (filter.priority) {
    conditions.push(Prisma.sql`t.priority = ${filter.priority}::"TaskPriority"`);
  }
  if (filter.dueFrom) {
    conditions.push(Prisma.sql`t."dueAt" >= ${filter.dueFrom}`);
  }
  if (filter.dueTo) {
    conditions.push(Prisma.sql`t."dueAt" <= ${filter.dueTo}`);
  }
  if (filter.overdue === true) {
    conditions.push(Prisma.sql`(t."dueAt" < ${filter.now} AND s.category <> 'DONE')`);
  } else if (filter.overdue === false) {
    conditions.push(Prisma.sql`NOT (t."dueAt" IS NOT NULL AND t."dueAt" < ${filter.now} AND s.category <> 'DONE')`);
  }
  if (filter.hasParent === true) {
    conditions.push(Prisma.sql`t."parentId" IS NOT NULL`);
  } else if (filter.hasParent === false) {
    conditions.push(Prisma.sql`t."parentId" IS NULL`);
  }
  if (filter.parentId) {
    conditions.push(Prisma.sql`t."parentId" = ${filter.parentId}::uuid`);
  }
  if (filter.watching === true) {
    conditions.push(Prisma.sql`EXISTS (SELECT 1 FROM task_watchers w2 WHERE w2."taskId" = t.id AND w2."userId" = ${viewer}::uuid)`);
  } else if (filter.watching === false) {
    conditions.push(Prisma.sql`NOT EXISTS (SELECT 1 FROM task_watchers w2 WHERE w2."taskId" = t.id AND w2."userId" = ${viewer}::uuid)`);
  }
  if (filter.titlePattern) {
    conditions.push(Prisma.sql`t.title ILIKE ${filter.titlePattern} ESCAPE '\\'`);
  }
  return conditions;
}

/** Due dates sort with unset ones last in both directions. */
function listOrder(sort: TaskSort): Prisma.Sql {
  const direction = sort.descending ? Prisma.sql`DESC` : Prisma.sql`ASC`;
  switch (sort.key) {
    case 'createdAt':
      return Prisma.sql`t."createdAt" ${direction}, t.id ${direction}`;
    case 'priority':
      return Prisma.sql`t.priority ${direction}, t.id ${direction}`;
    case 'dueAt':
      return Prisma.sql`(t."dueAt" IS NULL) ASC, t."dueAt" ${direction}, t.id ${direction}`;
  }
}

function listCursorCondition(sort: TaskSort, after: TaskListCursor): Prisma.Sql {
  const beyond = sort.descending ? Prisma.sql`<` : Prisma.sql`>`;
  switch (after.key) {
    case 'createdAt':
      return Prisma.sql`(t."createdAt", t.id) ${beyond} (${after.createdAt}::timestamptz, ${after.id}::uuid)`;
    case 'priority':
      return Prisma.sql`(t.priority, t.id) ${beyond} (${after.priority}::"TaskPriority", ${after.id}::uuid)`;
    case 'dueAt':
      return after.dueAt === null
        ? Prisma.sql`(t."dueAt" IS NULL AND t.id ${beyond} ${after.id}::uuid)`
        : Prisma.sql`(t."dueAt" IS NULL OR (t."dueAt", t.id) ${beyond} (${after.dueAt}::timestamptz, ${after.id}::uuid))`;
  }
}
