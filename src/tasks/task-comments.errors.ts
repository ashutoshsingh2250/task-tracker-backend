import { DomainError } from '../common/problems.js';

export class CommentNotFoundError extends DomainError {
  constructor() {
    super({ status: 404, code: 'comment-not-found', title: 'This comment no longer exists.' });
  }
}

export class CommentNotEditableError extends DomainError {
  constructor() {
    super({ status: 403, code: 'comment-not-editable', title: 'You can only change your own comments.' });
  }
}

export class CommentBodyRequiredError extends DomainError {
  constructor() {
    super({ status: 400, code: 'validation-failed', title: 'The comment body is required.' });
  }
}

export class CommentBodyTooLongError extends DomainError {
  constructor() {
    super({ status: 400, code: 'validation-failed', title: 'The comment is too long.', detail: 'Use at most 5000 characters.' });
  }
}

export class CommentRateLimitError extends DomainError {
  constructor() {
    super({ status: 429, code: 'comment-rate-limit', title: 'You are commenting too fast.', detail: 'Wait a moment before posting another comment.' });
  }
}

export class TaskArchivedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'task-archived', title: 'This task is archived', detail: 'Restore it before adding comments or attachments.' });
  }
}

export class AttachmentLimitError extends DomainError {
  constructor(limit: number) {
    super({ status: 409, code: 'attachment-limit', title: 'This task has the most attachments allowed', detail: `A task can have at most ${limit} attachments.` });
  }
}

export class S3UnavailableError extends DomainError {
  constructor() {
    super({ status: 503, code: 'object-storage-unavailable', title: 'Object storage is not configured.' });
  }
}

export class AttachmentNotFoundError extends DomainError {
  constructor() {
    super({ status: 404, code: 'attachment-not-found', title: 'This attachment no longer exists.' });
  }
}
