import { DomainError } from '../common/problems.js';

/** The request's version is not the task's current one: someone else changed it first. */
export class TaskVersionConflictError extends DomainError {
  constructor(currentVersion: number) {
    super({
      status: 409,
      code: 'task-version-conflict',
      title: 'This task was changed by someone else',
      detail: 'Load the task again, then make your change.',
      extensions: { currentVersion },
    });
  }
}

export class TaskNotEditableError extends DomainError {
  constructor() {
    super({ status: 403, code: 'task-not-editable', title: 'You can only change tasks you created or are assigned', detail: 'Ask the creator or the assignee to change it.' });
  }
}

export class TaskArchivedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'task-archived', title: 'This task is archived', detail: 'Restore it before changing it.' });
  }
}

export class TaskNotArchivedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'task-not-archived', title: 'This task is not archived' });
  }
}

export class ParentArchivedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'parent-task-archived', title: 'The parent task is archived', detail: 'Restore the parent task first.' });
  }
}

export class SubtaskLimitError extends DomainError {
  constructor(limit: number) {
    super({
      status: 409,
      code: 'subtask-limit-reached',
      title: 'This task has the most subtasks allowed',
      detail: `A task can have at most ${limit} subtasks. Archive one first.`,
      extensions: { limit },
    });
  }
}

export class TaskDailyLimitError extends DomainError {
  constructor(limit: number, retryAfterSeconds: number) {
    super({
      status: 429,
      code: 'task-daily-limit',
      title: 'You have created the most tasks allowed today',
      detail: `You can create at most ${limit} tasks a day. Try again tomorrow.`,
      extensions: { limit },
      headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) },
    });
  }
}

export class TaskStatusInUseError extends DomainError {
  constructor(taskCount: number, archivedTaskCount: number) {
    const total = taskCount + archivedTaskCount;
    super({
      status: 409,
      code: 'task-status-in-use',
      title: 'Tasks still use this status',
      detail: `${total} ${total === 1 ? 'task uses' : 'tasks use'} it, archived ones included. Move them to another status first.`,
      extensions: { taskCount, archivedTaskCount },
    });
  }
}

export class TaskStatusRequiredError extends DomainError {
  constructor(category: string) {
    super({
      status: 409,
      code: 'task-status-category-required',
      title: `The board needs a ${category} status`,
      detail: `Keep at least one active status in the ${category} category. Add another one first.`,
      extensions: { category },
    });
  }
}

export class TaskStatusNameTakenError extends DomainError {
  constructor() {
    super({ status: 409, code: 'task-status-name-taken', title: 'A status with this name already exists', detail: 'Choose another name.' });
  }
}

export class TaskStatusLimitError extends DomainError {
  constructor(limit: number) {
    super({
      status: 409,
      code: 'task-status-limit-reached',
      title: 'The board has the most statuses allowed',
      detail: `A board can have at most ${limit} active statuses. Deactivate one first.`,
      extensions: { limit },
    });
  }
}

export class TaskStatusInactiveError extends DomainError {
  constructor() {
    super({ status: 409, code: 'task-status-inactive', title: 'This status is deactivated' });
  }
}

/** A watcher must be able to see the task without the watch itself. */
export class WatcherCannotSeeTaskError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'watcher-cannot-see-task',
      title: 'This person cannot see the task',
      detail: 'Only people who created the task, are assigned to it, or can read tasks for its assignee can watch it.',
    });
  }
}

export class TaskRetryConflictError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'task-retry-conflict',
      title: 'This key belongs to another task change',
      detail: 'Use a new idempotency key for each new change.',
    });
  }
}
