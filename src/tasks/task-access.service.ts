import { Injectable } from '@nestjs/common';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { TaskArchivedError, TaskNotArchivedError, TaskNotEditableError, TaskVersionConflictError } from './tasks.errors.js';
import { type TaskRecord, TasksRepository } from './tasks.repository.js';

interface TaskPeople {
  id: string;
  creatorId: string;
  assigneeId: string | null;
}

/**
 * Who may see and change a task (docs/DECISIONS.md, "Tasks core (deliverable 9a)"). A task is visible to its
 * creator, its assignee, its watchers, and anyone whose tasks:read reaches its owner: the assignee, or the
 * creator while it is unassigned. Every task read and write starts here.
 */
@Injectable()
export class TaskAccessService {
  constructor(
    private readonly repo: TasksRepository,
    private readonly scope: ScopeService,
  ) {}

  async canSee(tx: TenantTransaction, access: Access, task: TaskPeople): Promise<boolean> {
    return (await this.canSeeWithoutWatching(tx, access, task)) || (await this.repo.isWatching(tx, task.id, access.userId));
  }

  /** Visibility that does not come from a watch: what a new watcher must already have. */
  async canSeeWithoutWatching(tx: TenantTransaction, access: Access, task: TaskPeople): Promise<boolean> {
    if (task.creatorId === access.userId || task.assigneeId === access.userId) {
      return true;
    }
    return this.scope.covers(tx, access, 'tasks:read', ownerOf(task));
  }

  /** The task if the actor can see it, locked FOR UPDATE when asked. Not found otherwise, so hidden tasks do not leak. */
  async visible(tx: TenantTransaction, access: Access, taskId: string, lock = false): Promise<TaskRecord> {
    const task = lock ? await this.repo.lockTask(tx, taskId) : await this.repo.findTask(tx, taskId);
    if (!task || !(await this.canSee(tx, access, task))) {
      throw new NotFoundError('Task');
    }
    return task;
  }

  /**
   * A locked task for a change: visible, at the version the client read, live (or archived, for a restore),
   * and editable by the actor.
   */
  async forChange(tx: TenantTransaction, access: Access, taskId: string, version: number, state: 'live' | 'archived'): Promise<TaskRecord> {
    const task = await this.visible(tx, access, taskId, true);
    assertVersion(task, version);
    if (state === 'live' && task.deletedAt !== null) {
      throw new TaskArchivedError();
    }
    if (state === 'archived' && task.deletedAt === null) {
      throw new TaskNotArchivedError();
    }
    if (!isEditor(access, task)) {
      throw new TaskNotEditableError();
    }
    return task;
  }
}

/** The user whose scope a task falls under: its assignee, or its creator while unassigned. */
export function ownerOf(task: { creatorId: string; assigneeId: string | null }): string {
  return task.assigneeId ?? task.creatorId;
}

/** tasks:write lets a user change tasks they created or are assigned. */
export function isEditor(access: Access, task: { creatorId: string; assigneeId: string | null }): boolean {
  return task.creatorId === access.userId || task.assigneeId === access.userId;
}

export function assertVersion(task: { version: number }, version: number): void {
  if (task.version !== version) {
    throw new TaskVersionConflictError(task.version);
  }
}
