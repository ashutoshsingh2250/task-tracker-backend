import { DomainError } from '../common/problems.js';

export class GeofenceLimitError extends DomainError {
  constructor(limit: number) {
    super({
      status: 409,
      code: 'geofence-limit-reached',
      title: 'This site has the most active geofences allowed',
      detail: `A site can have at most ${limit} active geofences. Deactivate one first.`,
      extensions: { limit },
    });
  }
}

/** Under the BLOCK policy a site with no active geofence would reject every punch. */
export class LastGeofenceError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'last-geofence-required',
      title: "This is the site's last active geofence",
      detail: 'Punches outside a geofence are blocked at this site. Add another geofence, or change the outside-fence policy, first.',
    });
  }
}

export class GeofenceInactiveError extends DomainError {
  constructor() {
    super({ status: 409, code: 'geofence-inactive', title: 'This geofence is deactivated' });
  }
}

export class ShiftNameTakenError extends DomainError {
  constructor() {
    super({ status: 409, code: 'shift-name-taken', title: 'A shift with this name already exists', detail: 'Choose another name.' });
  }
}

export class ShiftInUseError extends DomainError {
  constructor(assignmentCount: number) {
    super({
      status: 409,
      code: 'shift-in-use',
      title: 'This shift is still assigned',
      detail: `${assignmentCount} current or future ${assignmentCount === 1 ? 'assignment uses' : 'assignments use'} it. End or remove them first.`,
      extensions: { assignmentCount },
    });
  }
}

export interface AssignmentConflict {
  userId: string;
  assignmentId: string;
  shiftId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export class ShiftAssignmentOverlapError extends DomainError {
  constructor(conflicts: readonly AssignmentConflict[]) {
    super({
      status: 409,
      code: 'shift-assignment-overlap',
      title: 'The dates overlap another shift assignment',
      detail: 'A person can have one shift assignment on any date. End the existing assignment first, or choose other dates.',
      extensions: { conflicts },
    });
  }
}

export class ShiftAssignmentStartedError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'shift-assignment-started',
      title: 'This assignment has already started',
      detail: 'Only an assignment that starts in the future can be removed. Set effectiveTo to end it instead.',
    });
  }
}

export class AssigneesOutOfScopeError extends DomainError {
  constructor(userIds: readonly string[]) {
    super({
      status: 403,
      code: 'out-of-scope',
      title: 'This is outside your scope',
      detail: 'You can only assign shifts to people in your scope. Nothing was assigned.',
      extensions: { userIds },
    });
  }
}

export class AlreadyCheckedInError extends DomainError {
  constructor() {
    super({ status: 409, code: 'already-checked-in', title: 'You are already checked in', detail: 'Check out before checking in again.' });
  }
}

export class NotCheckedInError extends DomainError {
  constructor() {
    super({ status: 409, code: 'not-checked-in', title: 'You are not checked in', detail: 'Check in before checking out.' });
  }
}

export class SelfieRequiredError extends DomainError {
  constructor() {
    super({ status: 422, code: 'selfie-required', title: 'A selfie is required to punch here', detail: 'Take a selfie and punch again.' });
  }
}

/** Section 8.3.6: location is collected only after the user accepts the consent text. */
export class ConsentRequiredError extends DomainError {
  constructor() {
    super({
      status: 403,
      code: 'consent-required',
      title: 'Accept the location consent first',
      detail: 'Punching records your location. Read and accept the consent text, then punch again.',
    });
  }
}

export class SelfieStorageUnavailableError extends DomainError {
  constructor() {
    super({ status: 503, code: 'selfie-storage-unavailable', title: 'Selfie storage is not available', detail: 'Try again in a few minutes.' });
  }
}

export class RegularizationDateInFutureError extends DomainError {
  constructor() {
    super({ status: 422, code: 'regularization-date-in-future', title: 'This date has not happened yet', detail: 'Choose today or an earlier date.' });
  }
}

export class RegularizationWindowClosedError extends DomainError {
  constructor(windowDays: number) {
    super({
      status: 422,
      code: 'regularization-window-closed',
      title: 'This date is outside the regularization window',
      detail: `Corrections can be requested for the last ${windowDays} ${windowDays === 1 ? 'day' : 'days'}. Ask your manager or HR about older dates.`,
      extensions: { windowDays },
    });
  }
}

export class NoShiftAssignmentError extends DomainError {
  constructor() {
    super({ status: 422, code: 'no-shift-assignment', title: 'You have no shift on this date', detail: 'Ask your manager or HR to assign a shift first.' });
  }
}

export class NotActiveOnDateError extends DomainError {
  constructor() {
    super({ status: 422, code: 'not-active-on-date', title: 'You were not active on this date', detail: 'Corrections are only for dates you were employed and active.' });
  }
}

export class RegularizationTimesInvalidError extends DomainError {
  constructor(detail: string) {
    super({ status: 422, code: 'regularization-times-invalid', title: 'The proposed times do not fit this date', detail });
  }
}

export class CorrectionTypeMismatchError extends DomainError {
  /** `regularized`: the date already has an approved correction, which only WRONG_TIMES can replace. */
  constructor(correctionType: string, regularized = false) {
    super({
      status: 422,
      code: 'correction-type-mismatch',
      title: "The correction type does not match the day's punches",
      detail: regularized
        ? 'This date already has an approved correction. Use WRONG_TIMES to correct it again.'
        : 'Check which punches the day has and choose the type that describes the correction.',
      extensions: { correctionType, regularized },
    });
  }
}

export class DateCorrectionLimitError extends DomainError {
  constructor(limit: number) {
    super({
      status: 409,
      code: 'date-correction-limit',
      title: 'This date has the most approved corrections allowed',
      detail: `A date can be corrected at most ${limit} times. Ask HR to look at it.`,
      extensions: { limit },
    });
  }
}

export class RegularizationRequestOpenError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'regularization-request-open',
      title: 'You already have an open request for this date',
      detail: 'Wait for a decision, or cancel it and request again.',
    });
  }
}

export class TooManyOpenRequestsError extends DomainError {
  constructor(limit: number) {
    super({
      status: 409,
      code: 'too-many-open-requests',
      title: 'You have the most open requests allowed',
      detail: `You can have at most ${limit} open requests. Wait for decisions, or cancel some.`,
      extensions: { limit },
    });
  }
}

export class DailyRequestLimitError extends DomainError {
  constructor(limit: number, retryAfterSeconds: number) {
    super({
      status: 429,
      code: 'regularization-daily-limit',
      title: 'You have made the most requests allowed today',
      detail: `You can make at most ${limit} requests a day. Try again tomorrow.`,
      extensions: { limit },
      headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) },
    });
  }
}

/** Checked again at approval: the requester must still qualify for the date. */
export class RequesterNotEligibleError extends DomainError {
  constructor(reason: 'not-active-on-date' | 'no-shift-assignment') {
    super({
      status: 409,
      code: 'requester-not-eligible',
      title: 'This request can no longer be approved',
      detail:
        reason === 'not-active-on-date'
          ? 'The requester is no longer active on this date. Reject the request instead.'
          : 'The requester no longer has a shift on this date. Reject the request instead.',
      extensions: { reason },
    });
  }
}

export class RegularizationRequestClosedError extends DomainError {
  constructor(status: string) {
    super({
      status: 409,
      code: 'regularization-request-closed',
      title: 'This request is no longer pending',
      detail: 'It was already approved, rejected, or cancelled.',
      extensions: { status },
    });
  }
}

/** Nobody decides their own request, at any scope (docs/DECISIONS.md, "No self-approval"). */
export class SelfApprovalError extends DomainError {
  constructor() {
    super({ status: 403, code: 'self-approval-forbidden', title: 'You cannot decide your own request', detail: 'Another approver in scope decides it.' });
  }
}

/** Nobody reviews their own punches, at any scope. */
export class SelfReviewError extends DomainError {
  constructor() {
    super({ status: 403, code: 'self-review-forbidden', title: 'You cannot review your own punch', detail: 'Another approver in scope reviews it.' });
  }
}

/** Only a counted, flagged device punch is reviewed. */
export class PunchNotReviewableError extends DomainError {
  constructor(status: string) {
    super({
      status: 409,
      code: 'punch-not-reviewable',
      title: 'This punch does not need a review',
      detail: 'Only flagged punches are reviewed. Accepted punches count as they are, and rejected ones never count.',
      extensions: { status },
    });
  }
}

export class PunchAlreadyReviewedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'punch-already-reviewed', title: 'This punch has already been reviewed', detail: 'A punch is reviewed once.' });
  }
}

export class ViewLimitError extends DomainError {
  constructor(what: 'selfie' | 'map', limit: number, windowMinutes: number, retryAfterSeconds: number) {
    super({
      status: 429,
      code: 'view-limit-reached',
      title: `You have viewed the most ${what === 'selfie' ? 'selfies' : 'punch maps'} allowed for now`,
      detail: `You can view ${limit} every ${windowMinutes} minutes. Try again later.`,
      extensions: { limit, windowMinutes },
      headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) },
    });
  }
}

export class HolidayExistsError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'holiday-exists',
      title: 'A holiday already exists on this date',
      detail: 'There is one holiday per date for the tenant and for each site. Edit the existing one instead.',
    });
  }
}

export class OfflineSyncItemTooOldError extends DomainError {
  constructor(maxAgeMs: number, capturedAt: string) {
    super({
      status: 422,
      code: 'offline-sync-item-too-old',
      title: 'This queued punch is too old to sync',
      detail: `Queued punches must be captured within ${maxAgeMs} ms of the sync.`,
      extensions: { maxAgeMs, capturedAt },
    });
  }
}

