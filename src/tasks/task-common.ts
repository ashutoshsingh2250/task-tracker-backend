import { writeAudit } from '../audit/audit.repository.js';
import type { RequestMeta } from '../auth/auth-context.js';
import type { Prisma, TaskActivityType } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { FieldChange, TaskFields } from './task-rules.js';
import { isOverdue } from './task-rules.js';
import type { StatusRecord, TaskPeople, TaskRecord, TaskSummaryRow } from './tasks.repository.js';

export interface TaskStatusView {
  id: string;
  name: string;
  category: StatusRecord['category'];
  position: number;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface TaskSummaryView extends TaskPeople {
  id: string;
  title: string;
  status: { id: string; name: string; category: StatusRecord['category'] };
  priority: TaskRecord['priority'];
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  startAt: string | null;
  dueAt: string | null;
  completedAt: string | null;
  recurrenceRule: string | null;
  recurrenceTimeZone: string | null;
  recurrenceSourceId: string | null;
  recurrenceDate: string | null;
  overdue: boolean;
  version: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskView extends TaskSummaryView {
  description: string | null;
  subtaskCount: number;
  openSubtaskCount: number;
  watching: boolean;
}

export interface TaskWarning {
  code: 'open-subtasks';
  openSubtaskCount: number;
}

export interface TaskChangeView extends TaskView {
  warnings: TaskWarning[];
}

const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

export function statusView(status: StatusRecord): TaskStatusView {
  return {
    id: status.id,
    name: status.name,
    category: status.category,
    position: status.sortOrder,
    active: status.deletedAt === null,
    createdAt: status.createdAt.toISOString(),
    updatedAt: status.updatedAt.toISOString(),
  };
}

export function summaryView(row: TaskSummaryRow, now: Date): TaskSummaryView {
  return {
    id: row.id,
    title: row.title,
    status: { id: row.statusId, name: row.statusName, category: row.category },
    priority: row.priority,
    assigneeId: row.assigneeId,
    assigneeName: row.assigneeName,
    assignedByName: row.assignedByName,
    automaticAssignment: row.automaticAssignment,
    creatorId: row.creatorId,
    parentId: row.parentId,
    startAt: iso(row.startAt),
    dueAt: iso(row.dueAt),
    completedAt: iso(row.completedAt),
    recurrenceRule: row.recurrenceRule,
    recurrenceTimeZone: row.recurrenceTimeZone,
    recurrenceSourceId: row.recurrenceSourceId,
    recurrenceDate: iso(row.recurrenceDate),
    overdue: isOverdue(row.dueAt, row.category, now),
    version: row.version,
    archivedAt: iso(row.deletedAt),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function taskView(task: TaskRecord, extra: TaskPeople & { subtaskCount: number; openSubtaskCount: number; watching: boolean }, now: Date): TaskView {
  return {
    id: task.id,
    title: task.title,
    status: { id: task.status.id, name: task.status.name, category: task.status.category },
    priority: task.priority,
    assigneeId: task.assigneeId,
    creatorId: task.creatorId,
    parentId: task.parentId,
    startAt: iso(task.startAt),
    dueAt: iso(task.dueAt),
    completedAt: iso(task.completedAt),
    recurrenceRule: task.recurrenceRule,
    recurrenceTimeZone: task.recurrenceTimeZone,
    recurrenceSourceId: task.recurrenceSourceId,
    recurrenceDate: iso(task.recurrenceDate),
    overdue: isOverdue(task.dueAt, task.status.category, now),
    version: task.version,
    archivedAt: iso(task.deletedAt),
    createdAt: task.createdAt.toISOString(),
    updatedAt: task.updatedAt.toISOString(),
    description: task.description,
    ...extra,
  };
}

export function taskFields(task: TaskRecord): TaskFields {
  return {
    title: task.title,
    description: task.description,
    statusId: task.statusId,
    priority: task.priority,
    assigneeId: task.assigneeId,
    parentId: task.parentId,
    startAt: task.startAt,
    dueAt: task.dueAt,
    completedAt: task.completedAt,
    recurrenceRule: task.recurrenceRule,
    recurrenceTimeZone: task.recurrenceTimeZone,
    recurrenceSourceId: task.recurrenceSourceId,
    recurrenceDate: task.recurrenceDate,
    sortOrder: task.sortOrder,
    deletedAt: task.deletedAt,
  };
}

/** The changes an activity row of each type records. Moves and status changes carry the board key by name only. */
const STATUS_FIELDS = new Set(['statusId', 'completedAt', 'sortOrder']);

/**
 * Splits a PATCH's changes into activity rows: STATUS_CHANGED (status, completion, board key), ASSIGNED
 * (assignee), and UPDATED (everything else). Rows with no changes are left out.
 */
export function updateActivities(changes: readonly FieldChange[]): { type: TaskActivityType; changes: FieldChange[] }[] {
  const groups: { type: TaskActivityType; changes: FieldChange[] }[] = [
    { type: 'STATUS_CHANGED', changes: changes.filter((change) => STATUS_FIELDS.has(change.field)) },
    { type: 'ASSIGNED', changes: changes.filter((change) => change.field === 'assigneeId') },
    { type: 'UPDATED', changes: changes.filter((change) => !STATUS_FIELDS.has(change.field) && change.field !== 'assigneeId') },
  ];
  return groups.filter((group) => group.changes.length > 0);
}

/** The audit snapshot of a task: ids, enums, and dates only; never the title or description. */
export function auditFields(fields: TaskFields): Prisma.InputJsonObject {
  return {
    statusId: fields.statusId,
    priority: fields.priority,
    assigneeId: fields.assigneeId,
    parentId: fields.parentId,
    startAt: iso(fields.startAt),
    dueAt: iso(fields.dueAt),
    completedAt: iso(fields.completedAt),
    recurrenceRule: fields.recurrenceRule,
    recurrenceTimeZone: fields.recurrenceTimeZone,
    recurrenceSourceId: fields.recurrenceSourceId,
    recurrenceDate: iso(fields.recurrenceDate),
    deletedAt: iso(fields.deletedAt),
  };
}

/** Changes as JSON for activity data and audit entries. */
export function changesJson(changes: readonly FieldChange[]): Prisma.InputJsonArray {
  return changes.map((change) => ('from' in change ? { field: change.field, from: change.from ?? null, to: change.to ?? null } : { field: change.field }));
}

export interface TaskAuditInput {
  tenantId: string;
  actorId: string;
  action: string;
  taskId: string;
  before?: TaskFields;
  after?: TaskFields;
  changes: readonly FieldChange[];
  meta: RequestMeta;
  extra?: Prisma.InputJsonObject;
}

/** One audit entry for a task change, in the caller's transaction. Snapshots hold no text fields; changed text fields are named. */
export async function auditTask(tx: TenantTransaction, input: TaskAuditInput): Promise<void> {
  await writeAudit(tx, {
    tenantId: input.tenantId,
    actorType: 'USER',
    actorId: input.actorId,
    action: input.action,
    entityType: 'Task',
    entityId: input.taskId,
    before: input.before ? auditFields(input.before) : undefined,
    after: { ...(input.after ? auditFields(input.after) : {}), changedFields: input.changes.map((change) => change.field), ...input.extra },
    meta: input.meta,
  });
}
