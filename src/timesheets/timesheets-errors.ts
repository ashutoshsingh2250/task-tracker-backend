import { DomainError } from '../common/problems.js';

/** The task the entry points at is not in the tenant, or is archived. */
export class TimesheetTaskInvalidError extends DomainError {
  constructor(detail: string) {
    super({ status: 400, code: 'timesheet-task-invalid', title: 'The task is not valid', detail });
  }
}

/** A submitted entry can no longer be changed or removed. */
export class TimesheetEntryLockedError extends DomainError {
  constructor(status: string) {
    super({ status: 409, code: 'timesheet-entry-locked', title: 'This time entry is no longer editable', detail: 'It is ' + status.toLowerCase() + '.' });
  }
}

/** The week must be SUBMITTED before it can be decided; or a concurrent decision already moved it. */
export class TimesheetEntryNotSubmittedError extends DomainError {
  constructor(detail = 'Submit the week first.') {
    super({ status: 409, code: 'timesheet-entry-not-submitted', title: 'Only a submitted week can be approved or rejected', detail });
  }
}

/** An entry belongs to the caller only; approvers never edit it directly. */
export class TimesheetOwnershipError extends DomainError {
  constructor() {
    super({ status: 403, code: 'timesheet-not-own', title: 'You can only change your own time entries', detail: 'Approvers decide the submitted week; they do not edit it.' });
  }
}

/** The caller cannot approve or reject their own submitted week. */
export class TimesheetSelfApprovalError extends DomainError {
  constructor() {
    super({ status: 403, code: 'timesheet-self-approval-forbidden', title: 'You cannot approve your own timesheet', detail: 'Ask the next approver in the chain.' });
  }
}
/** The day is after today in the tenant's timezone. */
export class TimesheetDateInvalidError extends DomainError {
  constructor() {
    super({ status: 400, code: 'timesheet-date-invalid', title: 'The day is not valid', detail: 'Log time for today or an earlier day.' });
  }
}
/** That day already has a time entry; the day's minutes are one entry, edit it instead. */
export class TimesheetDayEntryExistsError extends DomainError {
  constructor() {
    super({ status: 409, code: 'timesheet-day-entry-exists', title: 'That day already has a time entry', detail: 'A day has one entry; edit it instead of adding another.' });
  }
}
/** The week has no open entries to submit or decide. */
export class TimesheetWeekEmptyError extends DomainError {
  constructor() {
    super({ status: 404, code: 'timesheet-week-empty', title: 'There is nothing to do for this week', detail: 'The week has no time entries in that state.' });
  }
}