import { DomainError } from '../common/problems.js';

export type UniqueUserField = 'email' | 'employeeCode' | 'phone';

const TAKEN: Record<UniqueUserField, { code: string; title: string }> = {
  email: { code: 'email-taken', title: 'Someone in this tenant already uses this email' },
  employeeCode: { code: 'employee-code-taken', title: 'Someone in this tenant already has this employee code' },
  phone: { code: 'phone-taken', title: 'Someone in this tenant already uses this phone number' },
};

/** Deactivated users keep their email, code, and phone, so reactivating them is the way back. */
export class UserFieldTakenError extends DomainError {
  constructor(readonly field: UniqueUserField) {
    super({
      status: 409,
      ...TAKEN[field],
      detail: 'If it belongs to a deactivated user, reactivate them instead.',
      extensions: { field },
    });
  }
}

export class UserStatusConflictError extends DomainError {
  constructor(code: 'user-not-active' | 'user-not-deactivated' | 'user-not-invited', title: string) {
    super({ status: 409, code, title });
  }
}

export class CannotDeactivateSelfError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'cannot-deactivate-self',
      title: 'You cannot deactivate your own account',
      detail: 'Ask another administrator to do it.',
    });
  }
}

export interface ManagedTeam {
  id: string;
  name: string;
}

/** Also lists the teams the user manages, when those block too, so one answer covers both fields. */
export class UserHasReportsError extends DomainError {
  constructor(reportCount: number, teams: ManagedTeam[] = []) {
    super({
      status: 409,
      code: 'user-has-reports',
      title: 'This user still has people reporting to them',
      detail:
        `Choose who the ${reportCount} ${reportCount === 1 ? 'person' : 'people'} will report to with reassignReportsTo.` +
        (teams.length > 0 ? ' The user also manages teams: choose their new manager with reassignTeamsTo.' : ''),
      extensions: teams.length > 0 ? { reportCount, teams } : { reportCount },
    });
  }
}

export class UserManagesTeamsError extends DomainError {
  constructor(teams: ManagedTeam[]) {
    super({
      status: 409,
      code: 'user-manages-teams',
      title: 'This user still manages teams',
      detail: `Choose the new manager of ${teams.map((team) => team.name).join(', ')} with reassignTeamsTo.`,
      extensions: { teams },
    });
  }
}

export class PlacementInactiveError extends DomainError {
  constructor(fields: string[]) {
    super({
      status: 409,
      code: 'user-placement-inactive',
      title: 'The user is placed on a deactivated unit or manager',
      detail: `Update ${fields.join(', ')} first, then reactivate the user.`,
      extensions: { fields },
    });
  }
}

export class ImportFileTooLargeError extends DomainError {
  constructor(maxBytes: number) {
    super({
      status: 413,
      code: 'import-file-too-large',
      title: 'The file is too large',
      detail: `Upload a CSV of at most ${maxBytes / (1024 * 1024)} MB.`,
    });
  }
}

export class ImportPlanError extends DomainError {
  constructor(
    code: 'import-plan-used' | 'import-plan-expired' | 'import-file-mismatch' | 'import-plan-stale',
    title: string,
    detail: string,
    extensions?: Record<string, unknown>,
  ) {
    super({ status: 409, code, title, detail, extensions });
  }
}
