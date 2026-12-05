import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { Prisma, type TaskStatusCategory } from '../generated/prisma/client.js';
import { invalidField, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { statusView, type TaskStatusView } from './task-common.js';
import { checkStatusName, MAX_ACTIVE_STATUSES, missingRequiredCategory } from './task-rules.js';
import { TaskStatusInactiveError, TaskStatusInUseError, TaskStatusLimitError, TaskStatusNameTakenError, TaskStatusRequiredError } from './tasks.errors.js';
import { type StatusRecord, TasksRepository } from './tasks.repository.js';

export interface StatusInput {
  name?: string;
  category?: TaskStatusCategory;
  position?: number;
}

/**
 * Task statuses: the board's columns, per tenant (docs/DECISIONS.md, "Tasks core (deliverable 9a)"). Any task
 * reader lists them; changes need settings:write at tenant scope. Every change takes the tenant's status lock,
 * so the TODO and DONE rule and the positions are checked against a stable set.
 */
@Injectable()
export class TaskStatusesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(ctx: AuthContext, includeInactive: boolean): Promise<TaskStatusView[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => (await this.repo.listStatuses(tx, includeInactive)).map(statusView));
  }

  async create(ctx: AuthContext, access: Access, input: Required<Pick<StatusInput, 'name' | 'category'>> & StatusInput, meta: RequestMeta): Promise<TaskStatusView> {
    const name = statusName(input.name);
    try {
      return await this.prisma.withTenant(ctx.tenantId, async (tx) => {
        this.scope.assertAtTenant(access, 'settings:write', 'Changing task statuses');
        await this.repo.lockStatuses(tx, ctx.tenantId);
        const live = await this.repo.listStatuses(tx, false);
        if (live.length >= MAX_ACTIVE_STATUSES) {
          throw new TaskStatusLimitError(MAX_ACTIVE_STATUSES);
        }
        if (await this.repo.statusNameTaken(tx, name)) {
          throw new TaskStatusNameTakenError();
        }
        const position = Math.min(input.position ?? live.length, live.length);
        const created = await this.repo.createStatus(tx, { tenantId: ctx.tenantId, name, category: input.category, sortOrder: position });
        const ordered = live.map((status) => status.id);
        ordered.splice(position, 0, created.id);
        await this.repo.setPositions(tx, ordered);
        await this.audit(tx, ctx, meta, 'task_status.created', created.id, undefined, { name, category: input.category, position });
        return statusView((await this.repo.findStatus(tx, created.id))!);
      });
    } catch (error) {
      throw nameViolation(error) ?? error;
    }
  }

  async update(ctx: AuthContext, access: Access, statusId: string, input: StatusInput, meta: RequestMeta): Promise<TaskStatusView> {
    requireSomeField(input, ['name', 'category', 'position']);
    const name = input.name === undefined ? undefined : statusName(input.name);
    try {
      return await this.prisma.withTenant(ctx.tenantId, async (tx) => {
        this.scope.assertAtTenant(access, 'settings:write', 'Changing task statuses');
        await this.repo.lockStatuses(tx, ctx.tenantId);
        const status = await this.liveStatus(tx, statusId);
        if (name !== undefined && name.toLowerCase() !== status.name.toLowerCase() && (await this.repo.statusNameTaken(tx, name, status.id))) {
          throw new TaskStatusNameTakenError();
        }
        const live = await this.repo.listStatuses(tx, false);
        if (input.category !== undefined && input.category !== status.category) {
          const usage = await this.repo.tasksUsingStatus(tx, status.id);
          if (usage.live + usage.archived > 0) {
            throw new TaskStatusInUseError(usage.live, usage.archived);
          }
          const missing = missingRequiredCategory(live.map((other) => (other.id === status.id ? { category: input.category! } : other)));
          if (missing) {
            throw new TaskStatusRequiredError(missing);
          }
        }
        const changed: { name?: string; category?: TaskStatusCategory } = {};
        if (name !== undefined && name !== status.name) {
          changed.name = name;
        }
        if (input.category !== undefined && input.category !== status.category) {
          changed.category = input.category;
        }
        if (Object.keys(changed).length > 0) {
          await this.repo.updateStatus(tx, status.id, changed);
        }
        const position = input.position === undefined ? status.sortOrder : Math.min(input.position, live.length - 1);
        if (position !== status.sortOrder) {
          const ordered = live.map((other) => other.id).filter((id) => id !== status.id);
          ordered.splice(position, 0, status.id);
          await this.repo.setPositions(tx, ordered);
        }
        const after = (await this.repo.findStatus(tx, status.id))!;
        if (Object.keys(changed).length > 0 || position !== status.sortOrder) {
          await this.audit(tx, ctx, meta, 'task_status.updated', status.id, statusSnapshot(status), statusSnapshot(after));
        }
        return statusView(after);
      });
    } catch (error) {
      throw nameViolation(error) ?? error;
    }
  }

  /**
   * Deactivates a status. Refused while any task uses it, archived ones included (they would come back to it
   * when restored), and when the board would be left without a live TODO or DONE status.
   */
  deactivate(ctx: AuthContext, access: Access, statusId: string, meta: RequestMeta): Promise<TaskStatusView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      this.scope.assertAtTenant(access, 'settings:write', 'Changing task statuses');
      await this.repo.lockStatuses(tx, ctx.tenantId);
      const status = await this.liveStatus(tx, statusId);
      const usage = await this.repo.tasksUsingStatus(tx, status.id);
      if (usage.live + usage.archived > 0) {
        throw new TaskStatusInUseError(usage.live, usage.archived);
      }
      const remaining = (await this.repo.listStatuses(tx, false)).filter((other) => other.id !== status.id);
      const missing = missingRequiredCategory(remaining);
      if (missing) {
        throw new TaskStatusRequiredError(missing);
      }
      const after = await this.repo.updateStatus(tx, status.id, { deletedAt: this.clock.now() });
      await this.repo.setPositions(tx, remaining.map((other) => other.id));
      await this.audit(tx, ctx, meta, 'task_status.deactivated', status.id, statusSnapshot(status), statusSnapshot(after));
      return statusView(after);
    });
  }

  /**
   * The status, locked FOR UPDATE so tasks that share-lock it (creates, moves, restores) finish first and are
   * counted. Not found if it is in no tenant the caller sees; 409 if deactivated.
   */
  private async liveStatus(tx: TenantTransaction, statusId: string): Promise<StatusRecord> {
    await this.repo.lockStatus(tx, statusId);
    const status = await this.repo.findStatus(tx, statusId);
    if (!status) {
      throw new NotFoundError('Task status');
    }
    if (status.deletedAt !== null) {
      throw new TaskStatusInactiveError();
    }
    return status;
  }

  private audit(
    tx: TenantTransaction,
    ctx: AuthContext,
    meta: RequestMeta,
    action: string,
    entityId: string,
    before: Prisma.InputJsonObject | undefined,
    after: Prisma.InputJsonObject,
  ): Promise<void> {
    return writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action, entityType: 'TaskStatus', entityId, before, after, meta });
  }
}

function statusName(raw: string): string {
  const checked = checkStatusName(raw);
  if ('problem' in checked) {
    throw invalidField('name', checked.problem);
  }
  return checked.value;
}

function statusSnapshot(status: StatusRecord): Prisma.InputJsonObject {
  return { name: status.name, category: status.category, position: status.sortOrder, deletedAt: status.deletedAt?.toISOString() ?? null };
}

/** Names are unique among live statuses ignoring case only by the service check; the partial index backs exact duplicates. */
function nameViolation(error: unknown): TaskStatusNameTakenError | null {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? new TaskStatusNameTakenError() : null;
}
