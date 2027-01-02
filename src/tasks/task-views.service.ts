import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { DEFAULT_PAGE_SIZE, type Page } from '../common/pagination.js';
import type { TaskActivityType, TaskPriority } from '../generated/prisma/client.js';
import { invalidField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TaskAccessService } from './task-access.service.js';
import { statusView, type TaskStatusView, type TaskSummaryView, summaryView } from './task-common.js';
import { containsPattern, decodeListCursor, DEFAULT_BOARD_COLUMN_SIZE, encodeListCursor, type FieldChange, TASK_PRIORITIES } from './task-rules.js';
import type { BoardQueryDto, TaskListQueryDto, TaskSortValue } from './tasks.dto.js';
import { type ActivityRow, type BoardCursor, type TaskFilter, type TaskListCursor, type TaskSort, TasksRepository, type TaskSummaryRow } from './tasks.repository.js';

export interface BoardColumnView {
  status: TaskStatusView;
  items: TaskSummaryView[];
  nextCursor: string | null;
}

export interface TaskActivityView {
  id: string;
  type: TaskActivityType;
  actorId: string | null;
  actorName: string | null;
  changes: FieldChange[];
  userId?: string;
  watcher?: 'added' | 'removed';
  createdAt: string;
}

type ListQuery = Omit<TaskListQueryDto, 'assigneeId'> & { assigneeId?: string };

/** Task reads (docs/DECISIONS.md, "Tasks core (deliverable 9a)"). Every query applies the viewer's visibility in SQL. */
@Injectable()
export class TaskViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  /** Visible tasks matching the filters, one page at a time. `mine` lists the caller's assigned tasks. */
  list(ctx: AuthContext, access: Access, query: ListQuery, mine: boolean): Promise<Page<TaskSummaryView>> {
    const sort = parseSort(query.sort ?? '-createdAt');
    const limit = query.limit ? Number(query.limit) : DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeTaskCursor(query.cursor, sort) : null;
    const dueFrom = query.dueFrom ? new Date(query.dueFrom) : undefined;
    const dueTo = query.dueTo ? new Date(query.dueTo) : undefined;
    if (dueFrom && dueTo && dueFrom.getTime() > dueTo.getTime()) {
      throw invalidField('dueTo', 'Choose a time at or after dueFrom.');
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      const filter: TaskFilter = {
        ...(await this.baseFilter(tx, ctx, access, query, now)),
        statusId: query.statusId,
        category: query.category,
        assigneeId: mine ? ctx.userId : query.assigneeId,
        dueFrom,
        dueTo,
        overdue: booleanOf(query.overdue),
        parentId: query.parentId,
      };
      const rows = await this.repo.listTasks(tx, filter, sort, after, limit);
      const more = rows.length > limit;
      const items = more ? rows.slice(0, limit) : rows;
      const last = items.at(-1);
      return { items: items.map((row) => summaryView(row, now)), nextCursor: more && last ? encodeTaskCursor(sort, last) : null };
    });
  }

  /** One column per live status, in position order, each with its first `limit` visible tasks in board order. */
  board(ctx: AuthContext, access: Access, query: BoardQueryDto): Promise<{ columns: BoardColumnView[] }> {
    const limit = query.limit ? Number(query.limit) : DEFAULT_BOARD_COLUMN_SIZE;
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      const filter = await this.baseFilter(tx, ctx, access, query, now);
      const columns: BoardColumnView[] = [];
      for (const status of await this.repo.listStatuses(tx, false)) {
        const rows = await this.repo.boardColumn(tx, filter, status.id, null, limit);
        columns.push({ status: statusView(status), ...boardPage(rows, limit, now) });
      }
      return { columns };
    });
  }

  /** The next page of one board column. */
  column(ctx: AuthContext, access: Access, statusId: string, query: BoardQueryDto & { cursor?: string }): Promise<Page<TaskSummaryView>> {
    const limit = query.limit ? Number(query.limit) : DEFAULT_BOARD_COLUMN_SIZE;
    const after = query.cursor ? decodeBoardCursor(query.cursor) : null;
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const now = this.clock.now();
      if (!(await this.repo.findStatus(tx, statusId))) {
        throw new NotFoundError('Task status');
      }
      const filter = await this.baseFilter(tx, ctx, access, query, now);
      return boardPage(await this.repo.boardColumn(tx, filter, statusId, after, limit), limit, now);
    });
  }

  /** The task's activity, newest first. */
  activity(ctx: AuthContext, access: Access, taskId: string, query: { limit?: string; cursor?: string }): Promise<Page<TaskActivityView>> {
    const limit = query.limit ? Number(query.limit) : DEFAULT_PAGE_SIZE;
    const after = query.cursor ? decodeActivityCursor(query.cursor) : null;
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      const rows = await this.repo.listActivity(tx, taskId, limit, after);
      const more = rows.length > limit;
      const items = more ? rows.slice(0, limit) : rows;
      const last = items.at(-1);
      return { items: items.map(activityView), nextCursor: more && last ? encodeListCursor([last.createdAt.toISOString(), last.id]) : null };
    });
  }

  private async baseFilter(tx: TenantTransaction, ctx: AuthContext, access: Access, query: BoardQueryDto, now: Date): Promise<TaskFilter> {
    const term = query.q?.trim();
    return {
      viewerId: ctx.userId,
      reach: await this.scope.reach(tx, access, 'tasks:read'),
      assigneeId: query.assigneeId,
      creatorId: query.creatorId,
      priority: query.priority,
      hasParent: booleanOf(query.hasParent),
      watching: booleanOf(query.watching),
      titlePattern: term ? containsPattern(term) : undefined,
      archived: query.archived ?? 'exclude',
      now,
    };
  }
}

function booleanOf(value: 'true' | 'false' | undefined): boolean | undefined {
  return value === undefined ? undefined : value === 'true';
}

function parseSort(value: TaskSortValue): TaskSort {
  const descending = value.startsWith('-');
  return { key: (descending ? value.slice(1) : value) as TaskSort['key'], descending };
}

const CURSOR_PROBLEM = 'Use the nextCursor from the previous page, with the same sort.';

function encodeTaskCursor(sort: TaskSort, row: TaskSummaryRow): string {
  switch (sort.key) {
    case 'createdAt':
      return encodeListCursor(['createdAt', row.createdAt.toISOString(), row.id]);
    case 'priority':
      return encodeListCursor(['priority', row.priority, row.id]);
    case 'dueAt':
      return encodeListCursor(['dueAt', row.dueAt?.toISOString() ?? null, row.id]);
  }
}

function decodeTaskCursor(cursor: string, sort: TaskSort): TaskListCursor {
  const shape = sort.key === 'priority' ? (['string', 'string', 'uuid'] as const) : sort.key === 'dueAt' ? (['string', 'date?', 'uuid'] as const) : (['string', 'date', 'uuid'] as const);
  const values = decodeListCursor(cursor, shape);
  if (!values || values[0] !== sort.key) {
    throw invalidField('cursor', CURSOR_PROBLEM);
  }
  const id = values[2] as string;
  switch (sort.key) {
    case 'createdAt':
      return { key: 'createdAt', createdAt: new Date(values[1] as string), id };
    case 'priority':
      if (!(TASK_PRIORITIES as readonly unknown[]).includes(values[1])) {
        throw invalidField('cursor', CURSOR_PROBLEM);
      }
      return { key: 'priority', priority: values[1] as TaskPriority, id };
    case 'dueAt':
      return { key: 'dueAt', dueAt: values[1] === null ? null : new Date(values[1] as string), id };
  }
}

function decodeBoardCursor(cursor: string): BoardCursor {
  const values = decodeListCursor(cursor, ['number', 'uuid']);
  if (!values) {
    throw invalidField('cursor', "Use the column's nextCursor, with the same filters.");
  }
  return { sortOrder: values[0] as number, id: values[1] as string };
}

function decodeActivityCursor(cursor: string): { createdAt: Date; id: string } {
  const values = decodeListCursor(cursor, ['date', 'uuid']);
  if (!values) {
    throw invalidField('cursor', 'Use the nextCursor from the previous page.');
  }
  return { createdAt: new Date(values[0] as string), id: values[1] as string };
}

function boardPage(rows: TaskSummaryRow[], limit: number, now: Date): Page<TaskSummaryView> {
  const more = rows.length > limit;
  const items = more ? rows.slice(0, limit) : rows;
  const last = items.at(-1);
  return { items: items.map((row) => summaryView(row, now)), nextCursor: more && last ? encodeListCursor([last.sortOrder, last.id]) : null };
}

function activityView(row: ActivityRow): TaskActivityView {
  const data = (row.data ?? {}) as { changes?: FieldChange[]; userId?: string; watcher?: 'added' | 'removed' };
  return {
    id: row.id,
    type: row.type,
    actorId: row.actorId,
    actorName: row.actor?.name ?? null,
    changes: data.changes ?? [],
    ...(data.userId ? { userId: data.userId } : {}),
    ...(data.watcher ? { watcher: data.watcher } : {}),
    createdAt: row.createdAt.toISOString(),
  };
}
