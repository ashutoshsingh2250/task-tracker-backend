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
