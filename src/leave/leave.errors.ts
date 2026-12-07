import { DomainError } from '../common/problems.js';

/** A leave-type name or code is already used in the tenant. */
export class LeaveTypeNameTakenError extends DomainError {
  constructor(field: 'name' | 'code') {
    const title = field === 'name' ? 'A leave type with this name already exists' : 'A leave type with this code already exists';
    const detail = field === 'name' ? 'Choose another name.' : 'Choose another code.';
    super({ status: 409, code: field === 'name' ? 'leave-type-name-taken' : 'leave-type-code-taken', title, detail });
  }
}

/** The leave type is not active, so it cannot back a new request. */
export class LeaveTypeInactiveError extends DomainError {
  constructor() {
    super({ status: 409, code: 'leave-type-inactive', title: 'This leave type is deactivated', detail: 'Reactivate it before using it.' });
  }
}

/** The tenant must keep at least one active leave type. */
export class LeaveTypeRequiredError extends DomainError {
  constructor() {
    super({ status: 409, code: 'leave-type-required', title: 'The tenant needs at least one active leave type', detail: 'Reactive one or add another first.' });
  }
}

export class LeaveTypeInUseError extends DomainError {
  constructor(requestCount: number) {
    super({
      status: 409,
      code: 'leave-type-in-use',
      title: 'Leave requests still use this type',
      detail: requestCount === 1 ? 'One leave request uses it. Resolve it first.' : requestCount + ' leave requests use it. Resolve them first.',
      extensions: { requestCount },
    });
  }
}

/** The request's range or day part is not valid. */
export class LeaveRangeInvalidError extends DomainError {
  constructor(detail: string) {
    super({ status: 400, code: 'leave-range-invalid', title: 'The leave range is not valid', detail });
  }
}

/** The request would overlap an approved leave of the same user on the same dates. */
export class LeaveOverlapError extends DomainError {
  constructor(dates: string[]) {
    super({
      status: 409,
      code: 'leave-overlap',
      title: 'The dates overlap your approved leave',
      detail: 'Pick dates that do not overlap your other approved leave.',
      extensions: { dates },
    });
  }
}

/** The request would fall on a holiday. */
export class LeaveHolidayConflictError extends DomainError {
  constructor(dates: string[]) {
    super({
      status: 409,
      code: 'leave-holiday-conflict',
      title: 'The dates fall on a holiday',
      detail: 'Those dates are already a holiday, so no leave is needed for them.',
      extensions: { dates },
    });
  }
}

/** The request is in the future or before the user joined. */
export class LeaveDateInvalidError extends DomainError {
  constructor(detail: string) {
    super({ status: 400, code: 'leave-date-invalid', title: 'The leave date is not valid', detail });
  }
}

/** The balance is not enough to cover the requested days. */
export class LeaveBalanceInsufficientError extends DomainError {
  constructor(availableDays: number, requestedDays: number) {
    super({
      status: 409,
      code: 'leave-balance-insufficient',
      title: 'You do not have enough leave balance',
      detail: 'You have ' + availableDays + ' days available and this request is for ' + requestedDays + '.',
      extensions: { availableDays, requestedDays },
    });
  }
}

/** A leave request can only be closed while it is still PENDING. */
export class LeaveRequestClosedError extends DomainError {
  constructor(status: string) {
    super({ status: 409, code: 'leave-request-closed', title: 'This leave request is no longer pending', detail: 'It is already ' + status.toLowerCase() + '.' });
  }
}

/** The actor cannot approve or reject their own leave request. */
export class LeaveSelfApprovalError extends DomainError {
  constructor() {
    super({ status: 403, code: 'self-approval-forbidden', title: 'You cannot approve your own leave request', detail: 'Ask the next approver in the chain.' });
  }
}

/** The request is at a stage this approver does not decide: the manager goes first, then HR. */
export class LeaveWrongStageError extends DomainError {
  constructor(stage: string, detail?: string) {
    const waiting = stage === 'MANAGER' ? 'The manager must approve first' : 'HR must approve next';
    super({ status: 409, code: 'leave-wrong-stage', title: 'This request is waiting for another approver', detail: detail ?? waiting });
  }
}


/** An open (pending) leave request of the user already covers these dates. */
export class LeaveOpenOverlapError extends DomainError {
  constructor() {
    super({ status: 409, code: 'leave-open-overlap', title: 'You already have an open leave request for these dates', detail: 'Cancel it or wait for it to be decided first.' });
  }
}
