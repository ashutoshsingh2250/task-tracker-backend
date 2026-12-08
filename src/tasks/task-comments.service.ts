import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { TaskAccessService } from './task-access.service.js';
import { TasksRepository, type NewActivity } from './tasks.repository.js';
import {
  CommentBodyRequiredError,
  CommentBodyTooLongError,
  CommentRateLimitError,
  CommentNotEditableError,
  CommentNotFoundError,
  TaskArchivedError,
} from './task-comments.errors.js';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { RequestValidationError } from '../common/problems.js';
import { codePointLength, COMMENT_BODY_MAX_LENGTH, COMMENT_RATE_LIMIT_PER_MINUTE } from './task-rules.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

const COMMENT_ACTIVITY_TYPE = 'COMMENTED' as const;
const ONE_MINUTE = 60_000;

/** Resolve `@[uuid]` mentions to active users in the current tenant. */
async function resolveMentions(tx: TenantTransaction, tenantId: string, body: string): Promise<string[]> {
  const candidates = [...body.matchAll(/@\[([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]/gi)]
    .map((match) => match[1].toLowerCase());
  const unique = [...new Set(candidates)];
  if (unique.length === 0) {
    return [];
  }
  const active = await tx.user.findMany({
    where: { tenantId, id: { in: unique }, status: 'ACTIVE' },
    select: { id: true },
  });
  const activeIds = new Set(active.map((user) => user.id));
  return unique.filter((id) => activeIds.has(id));
}

export interface CommentView {
  id: string;
  taskId: string;
  authorId: string;
  body: string;
  mentionedUserIds: string[];
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Task comments (PROJECT_SPEC.md Section 8.4, deliverable 9b). The caller must be able to see the task.
 * Authors can change or remove their own comments. Audit and activity are recorded in the same transaction.
 */
@Injectable()
export class TaskCommentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
  ) {}

  async create(user: AuthContext, access: Access, taskId: string, body: string, meta: RequestMeta): Promise<CommentView> {
    const result = await this.prisma.withTenant(user.tenantId, async (tx) => {
      const task = await this.tasks.visible(tx, access, taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      const bodyValue = checkBody(body);
      const mentionedUserIds = await resolveMentions(tx, user.tenantId, bodyValue);
      const now = this.clock.now();
      await this.rateLimit(tx, user.tenantId, user.userId, taskId, now);
      const row = await tx.taskComment.create({
        data: {
          id: randomUUID(),
          tenantId: user.tenantId,
          taskId,
          authorId: user.userId,
          body: bodyValue,
          mentionedUserIds,
          createdAt: now,
          updatedAt: now,
        },
        select: { id: true, createdAt: true, updatedAt: true },
      });
      await this.repo.insertActivities(tx, [activity(user.tenantId, taskId, user.userId, now)]);
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'task.comment.created',
        entityType: 'Task',
        entityId: taskId,
        after: { commentId: row.id, bodyLength: codePointLength(bodyValue) },
        meta,
      });
      const mentionIds = mentionedUserIds.filter((id) => id !== user.userId);
      let jobs: import('../notifications/notification-delivery.js').DeliveryJob[] = [];
      if (mentionIds.length > 0) {
        const recipients = await tx.user.findMany({ where: { tenantId: user.tenantId, id: { in: mentionIds }, status: 'ACTIVE' }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
        jobs = await this.notifications.create(tx, { tenantId: user.tenantId, recipients: recipients.map((recipient) => ({ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs })), type: 'task_mention', payload: { taskId, commentId: row.id }, dedupeKey: `task:${taskId}:comment:${row.id}:mention` });
      }
      return { view: { id: row.id, taskId, authorId: user.userId, body: bodyValue, mentionedUserIds, deletedAt: null, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() }, jobs };
    });
    await this.notifications.dispatchAfterCommit(user.tenantId, result.jobs);
    return result.view;
  }

  list(user: AuthContext, access: Access, taskId: string, query: { limit?: string; cursor?: string }): Promise<{ items: CommentView[]; nextCursor: string | null }> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      const page = pageRequest(query);
      const rows = await this.repo.listComments(tx, taskId, page.limit, page.after);
      const hasMore = rows.length > page.limit;
      const pageRows = hasMore ? rows.slice(0, page.limit) : rows;
      const items = pageRows.map(toView);
      const nextCursor = hasMore ? encodeCursor(pageRows[pageRows.length - 1]) : null;
      return { items, nextCursor };
    });
  }

  async update(user: AuthContext, access: Access, commentId: string, body: string, meta: RequestMeta): Promise<CommentView> {
    const result = await this.prisma.withTenant(user.tenantId, async (tx) => {
      const existing = await tx.taskComment.findFirst({
        where: { id: commentId, deletedAt: null },
        select: { id: true, taskId: true, authorId: true, body: true, mentionedUserIds: true },
      });
      if (!existing) {
        throw new CommentNotFoundError();
      }
      const task = await this.tasks.visible(tx, access, existing.taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      if (existing.authorId !== user.userId) {
        throw new CommentNotEditableError();
      }
      const bodyValue = checkBody(body);
      const mentionedUserIds = await resolveMentions(tx, user.tenantId, bodyValue);
      const now = this.clock.now();
      const updated = await tx.taskComment.update({
        where: { id: commentId },
        data: { body: bodyValue, mentionedUserIds, updatedAt: now },
        select: { id: true, taskId: true, authorId: true, body: true, mentionedUserIds: true, deletedAt: true, createdAt: true, updatedAt: true },
      });
      await this.repo.insertActivities(tx, [activity(user.tenantId, existing.taskId, user.userId, now)]);
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'task.comment.updated',
        entityType: 'Task',
        entityId: existing.taskId,
        after: { commentId: existing.id, bodyLength: codePointLength(bodyValue) },
        meta,
      });
      const newMentionIds = mentionedUserIds.filter((id) => id !== user.userId && !existing.mentionedUserIds.includes(id));
      let jobs: import('../notifications/notification-delivery.js').DeliveryJob[] = [];
      if (newMentionIds.length > 0) {
        const recipients = await tx.user.findMany({ where: { tenantId: user.tenantId, id: { in: newMentionIds }, status: 'ACTIVE' }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
        jobs = await this.notifications.create(tx, { tenantId: user.tenantId, recipients: recipients.map((recipient) => ({ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs })), type: 'task_mention', payload: { taskId: existing.taskId, commentId: existing.id }, dedupeKey: `task:${existing.taskId}:comment:${existing.id}:mention:${updated.updatedAt.toISOString()}` });
      }
      return { view: toView(updated), jobs };
    });
    await this.notifications.dispatchAfterCommit(user.tenantId, result.jobs);
    return result.view;
  }

  remove(user: AuthContext, access: Access, commentId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      const existing = await tx.taskComment.findFirst({
        where: { id: commentId, deletedAt: null },
        select: { id: true, taskId: true, authorId: true },
      });
      if (!existing) {
        throw new CommentNotFoundError();
      }
      const task = await this.tasks.visible(tx, access, existing.taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      if (existing.authorId !== user.userId) {
        throw new CommentNotEditableError();
      }
      const now = this.clock.now();
      await tx.taskComment.update({ where: { id: commentId }, data: { body: '', mentionedUserIds: [], deletedAt: now, updatedAt: now } });
      await this.repo.insertActivities(tx, [activity(user.tenantId, existing.taskId, user.userId, now)]);
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'task.comment.removed',
        entityType: 'Task',
        entityId: existing.taskId,
        after: { commentId: existing.id },
        meta,
      });
    });
  }

  private async rateLimit(tx: TenantTransaction, tenantId: string, userId: string, taskId: string, now: Date): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-comments:${tenantId}:${userId}:${taskId}`}, 0))`;
    const since = new Date(now.getTime() - ONE_MINUTE);
    const count = await tx.taskComment.count({ where: { tenantId, authorId: userId, taskId, createdAt: { gte: since } } });
    if (count >= COMMENT_RATE_LIMIT_PER_MINUTE) {
      throw new CommentRateLimitError();
    }
  }
}

function activity(tenantId: string, taskId: string, actorId: string, createdAt: Date): NewActivity {
  return {
    tenantId,
    taskId,
    actorId,
    type: COMMENT_ACTIVITY_TYPE,
    data: { changes: [{ field: 'body' }] },
    createdAt,
  };
}

function toView(row: { id: string; taskId: string; authorId: string; body: string; mentionedUserIds: string[]; deletedAt: Date | null; createdAt: Date; updatedAt: Date }): CommentView {
  return {
    id: row.id,
    taskId: row.taskId,
    authorId: row.authorId,
    body: row.body,
    mentionedUserIds: row.mentionedUserIds,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function encodeCursor(row: { createdAt: Date; id: string }): string {
  return Buffer.from(JSON.stringify({ createdAt: row.createdAt.toISOString(), id: row.id })).toString('base64url');
}

const COMMENT_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function invalidCommentPage(field: 'cursor' | 'limit'): RequestValidationError {
  const message = field === 'cursor' ? 'Use the nextCursor from the previous page.' : 'Must be a whole number from 1 to 100.';
  return new RequestValidationError([{ field, messages: [message] }]);
}

function pageRequest(query: { limit?: string; cursor?: string }): { limit: number; after: { createdAt: Date; id: string } | null } {
  let limit = 50;
  if (query.limit !== undefined) {
    if (!/^(?:[1-9]\d?|100)$/.test(query.limit)) {
      throw invalidCommentPage('limit');
    }
    limit = Number(query.limit);
  }
  let after: { createdAt: Date; id: string } | null = null;
  if (query.cursor) {
    try {
      const value: unknown = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (typeof value === 'object' && value !== null && 'createdAt' in value && 'id' in value && typeof value.createdAt === 'string' && typeof value.id === 'string' && COMMENT_UUID.test(value.id)) {
        const createdAt = new Date(value.createdAt);
        if (!Number.isNaN(createdAt.getTime())) {
          after = { createdAt, id: value.id };
        }
      }
    } catch {
      // reported below
    }
    if (!after) {
      throw invalidCommentPage('cursor');
    }
  }
  return { limit, after };
}

function checkBody(raw: string): string {
  const value = raw.trim();
  if (value.length === 0) {
    throw new CommentBodyRequiredError();
  }
  if (codePointLength(value) > COMMENT_BODY_MAX_LENGTH) {
    throw new CommentBodyTooLongError();
  }
  return value;
}
