import type { App } from 'supertest/types.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { auditText } from './auth-fixtures.js';
import { apiGet, apiPost, bodyOf } from './test-app.js';

export interface TaskBody {
  id: string;
  title: string;
  description?: string | null;
  status: { id: string; name: string; category: string };
  priority: string;
  assigneeId: string | null;
  creatorId: string;
  parentId: string | null;
  startAt: string | null;
  dueAt: string | null;
  completedAt: string | null;
  overdue: boolean;
  version: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  subtaskCount?: number;
  openSubtaskCount?: number;
  watching?: boolean;
  warnings?: { code: string; openSubtaskCount: number }[];
}

export interface StatusBody {
  id: string;
  name: string;
  category: 'TODO' | 'IN_PROGRESS' | 'REVIEW' | 'DONE';
  position: number;
  active: boolean;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

let counter = 0;

/** A fictional task title, unique within a run. */
export function taskTitle(prefix = 'Task'): string {
  counter += 1;
  return `${prefix} ${counter} ${Math.random().toString(36).slice(2, 8)}`;
}

export async function createTask(server: App, cookie: string, body: Record<string, unknown> = {}): Promise<TaskBody> {
  const response = await apiPost(server, '/tasks').set('Cookie', cookie).send({ title: taskTitle(), ...body });
  if (response.status !== 201) {
    throw new Error(`POST /tasks returned ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return bodyOf<TaskBody>(response);
}

export async function listStatuses(server: App, cookie: string): Promise<StatusBody[]> {
  return bodyOf<StatusBody[]>(await apiGet(server, '/task-statuses').set('Cookie', cookie).expect(200));
}

/** The live statuses by category (the first of each), as seeded: To do, In progress, In review, Done. */
export async function statusIds(server: App, cookie: string): Promise<Record<StatusBody['category'], string>> {
  const statuses = await listStatuses(server, cookie);
  const first = (category: StatusBody['category']) => statuses.find((s) => s.category === category)!.id;
  return { TODO: first('TODO'), IN_PROGRESS: first('IN_PROGRESS'), REVIEW: first('REVIEW'), DONE: first('DONE') };
}

/** Every page of a task list from `start` (the first page when null), following nextCursor. */
export async function allPages<T>(server: App, cookie: string, path: string, start: string | null = null): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = start;
  do {
    const separator = path.includes('?') ? '&' : '?';
    const url: string = cursor ? `${path}${separator}cursor=${encodeURIComponent(cursor)}` : path;
    const page = bodyOf<Page<T>>(await apiGet(server, url).set('Cookie', cookie).expect(200));
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

/** The live tasks of a column in board order, read straight from the database. */
export function columnOrder(owner: PrismaClient, tenantId: string, statusId: string) {
  return runInTenant(owner, tenantId, (tx) =>
    tx.task.findMany({ where: { statusId, deletedAt: null }, orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }], select: { id: true, sortOrder: true } }),
  );
}

/** Activity and audit rows of a tenant's tasks, as JSON text, to check that no title or description leaked. */
export async function taskTrailText(owner: PrismaClient, tenantId: string): Promise<string> {
  return runInTenant(owner, tenantId, async (tx) => {
    const activity = await tx.taskActivity.findMany();
    const audit = await tx.auditLog.findMany({ where: { entityType: { in: ['Task', 'TaskStatus'] } } });
    return auditText({ activity, audit });
  });
}
