import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { invalidField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { AccessService } from '../rbac/access.service.js';
import { OutOfScopeError, PermissionDeniedError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TaskAccessService } from './task-access.service.js';
import { TaskArchivedError, WatcherCannotSeeTaskError } from './tasks.errors.js';
import { TasksRepository } from './tasks.repository.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

export interface TaskWatcherView {
  userId: string;
  name: string;
  createdAt: string;
}

/**
 * Task watchers (docs/DECISIONS.md, "Tasks core (deliverable 9a)"). Anyone who sees a task can watch or unwatch
 * it themselves. Adding or removing someone else needs tasks:assign covering them, and a new watcher must be
 * able to see the task without the watch. Explicit changes are recorded as WATCHER_CHANGED activity.
 */
@Injectable()
export class TaskWatchersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly scope: ScopeService,
    private readonly accessService: AccessService,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
  ) {}

  list(ctx: AuthContext, access: Access, taskId: string, query: { limit?: string; cursor?: string }): Promise<Page<TaskWatcherView>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      const rows = await this.repo.listWatchers(tx, taskId, page.limit, page.after);
      return toPage(
        rows.map((row) => ({ id: row.userId, name: row.user.name, createdAt: row.createdAt })),
        page.limit,
        (row) => ({ userId: row.id, name: row.name, createdAt: row.createdAt.toISOString() }),
      );
    });
  }

  /** Idempotent: watching a task already watched changes nothing. */
  async add(ctx: AuthContext, access: Access, taskId: string, userId: string, meta: RequestMeta): Promise<void> {
    const jobs = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const task = await this.tasks.visible(tx, access, taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      if (userId !== ctx.userId) {
        await this.assertOther(tx, access, userId, 'Adding someone else as a watcher');
        if ((await this.repo.shareUser(tx, userId)) !== 'ACTIVE') {
          throw invalidField('userId', 'Choose an active user.');
        }
        const watcherAccess = await this.accessService.loadIn(tx, { userId, tenantId: ctx.tenantId });
        if (!(await this.tasks.canSeeWithoutWatching(tx, watcherAccess, task))) {
          throw new WatcherCannotSeeTaskError();
        }
      }
      let dispatchJobs: import('../notifications/notification-delivery.js').DeliveryJob[] = [];
      if (await this.repo.addWatcher(tx, { tenantId: ctx.tenantId, taskId, userId, createdAt: this.clock.now() })) {
        await this.record(tx, ctx, taskId, userId, 'added', meta);
        if (userId !== ctx.userId) {
          const recipient = await tx.user.findFirst({ where: { tenantId: ctx.tenantId, id: userId, status: 'ACTIVE' }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
          if (recipient) {
            dispatchJobs = await this.notifications.create(tx, { tenantId: ctx.tenantId, recipients: [{ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs }], type: 'task_watcher_added', payload: { taskId }, dedupeKey: `task:${taskId}:watcher:${recipient.id}:added` });
          }
        }
      }
      return dispatchJobs;
    });
    await this.notifications.dispatchAfterCommit(ctx.tenantId, jobs);
  }

  /** Idempotent: removing someone who does not watch changes nothing. */
  remove(ctx: AuthContext, access: Access, taskId: string, userId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      if (userId !== ctx.userId) {
        await this.assertOther(tx, access, userId, 'Removing someone else as a watcher');
      }
      if (await this.repo.removeWatcher(tx, taskId, userId)) {
        await this.record(tx, ctx, taskId, userId, 'removed', meta);
      }
    });
  }

  private async assertOther(tx: TenantTransaction, access: Access, userId: string, action: string): Promise<void> {
    if (!access.has('tasks:assign')) {
      throw new PermissionDeniedError(`${action} needs tasks:assign.`);
    }
    if (!(await this.scope.covers(tx, access, 'tasks:assign', userId))) {
      throw new OutOfScopeError(`${action} needs tasks:assign covering them.`);
    }
  }

  private async record(tx: TenantTransaction, ctx: AuthContext, taskId: string, userId: string, watcher: 'added' | 'removed', meta: RequestMeta): Promise<void> {
    const now = this.clock.now();
    await this.repo.insertActivities(tx, [
      { tenantId: ctx.tenantId, taskId, actorId: ctx.userId, type: 'WATCHER_CHANGED', data: { changes: [], userId, watcher }, createdAt: now },
    ]);
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: 'USER',
      actorId: ctx.userId,
      action: watcher === 'added' ? 'task.watcher_added' : 'task.watcher_removed',
      entityType: 'Task',
      entityId: taskId,
      after: { userId },
      meta,
    });
  }
}
