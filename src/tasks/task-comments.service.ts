import { Injectable, Logger } from '@nestjs/common';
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
import { codePointLength, COMMENT_BODY_MAX_LENGTH, COMMENT_RATE_LIMIT_PER_MINUTE } from './task-rules.js';

const COMMENT_ACTIVITY_TYPE = 'COMMENTED' as const;
const ONE_MINUTE = 60_000;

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
  ) {}

  create(user: AuthContext, access: Access, taskId: string, body: string, meta: RequestMeta): Promise<CommentView> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      const task = await this.tasks.visible(tx, access, taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      const bodyValue = checkBody(body);
      const now = this.clock.now();
      const row = await tx.taskComment.create({
        data: {
          id: randomUUID(),
          tenantId: user.tenantId,
          taskId,
          authorId: user.userId,
          body: bodyValue,
          mentionedUserIds: [],
          createdAt: now,
          updatedAt: now,
        },
        select: { id: true, createdAt: true, updatedAt: true },
      });
      await this.rateLimit(tx, user.tenantId, user.userId, taskId);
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
      return { id: row.id, taskId, authorId: user.userId, body: bodyValue, mentionedUserIds: [], deletedAt: null, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString() };
    });
  }

  list(user: AuthContext, access: Access, taskId: string, query: { limit?: string; cursor?: string }): Promise<{ items: CommentView[]; nextCursor: string | null }> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      const page = pageRequest(query);
      const rows = await this.repo.listComments(tx, taskId, page.limit, page.after);
      const items = rows.map(toView);
      const hasMore = items.length > page.limit;
      if (hasMore) items.pop();
      const nextCursor = hasMore ? encodeCursor(rows[rows.length - 1]) : null;
      return { items, nextCursor };
    });
  }

  update(user: AuthContext, access: Access, commentId: string, body: string, meta: RequestMeta): Promise<CommentView> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      const existing = await tx.taskComment.findFirst({
        where: { id: commentId, deletedAt: null },
        select: { id: true, taskId: true, authorId: true, body: true },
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
      const now = this.clock.now();
      const updated = await tx.taskComment.update({
        where: { id: commentId },
        data: { body: bodyValue, updatedAt: now },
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
      return toView(updated);
    });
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

  private async rateLimit(tx: TenantTransaction, tenantId: string, userId: string, taskId: string): Promise<void> {
    const since = new Date(this.clock.now().getTime() - ONE_MINUTE);
    const count = await tx.taskComment.count({ where: { tenantId: tenantId as unknown as string, authorId: userId, taskId, createdAt: { gte: since } } });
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

function pageRequest(query: { limit?: string; cursor?: string }): { limit: number; after: { createdAt: Date; id: string } | null } {
  const limit = Math.min(Number(query.limit ?? 50), 100);
  let after: { createdAt: Date; id: string } | null = null;
  if (query.cursor) {
    try {
      const value = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (value.createdAt && value.id) {
        after = { createdAt: new Date(value.createdAt), id: value.id };
      }
    } catch {
      // ignore invalid cursor
    }
  }
  return { limit: limit + 1, after };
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
