import { DomainError } from '../common/problems.js';

export type BlockerKind = 'sites' | 'departments' | 'teams' | 'active-users' | 'geofences' | 'holidays' | 'role-assignments';

export interface Blocker {
  kind: BlockerKind;
  count: number;
}

const BLOCKER_NOUNS: Record<BlockerKind, [string, string]> = {
  sites: ['site', 'sites'],
  departments: ['subdepartment', 'subdepartments'],
  teams: ['team', 'teams'],
  'active-users': ['active or invited user', 'active or invited users'],
  geofences: ['active geofence', 'active geofences'],
  holidays: ['upcoming holiday', 'upcoming holidays'],
  'role-assignments': ['role assignment', 'role assignments'],
};

function describe(blockers: readonly Blocker[]): string {
  const parts = blockers.map(({ kind, count }) => `${count} ${BLOCKER_NOUNS[kind][count === 1 ? 0 : 1]}`);
  return parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** A unit that something still depends on cannot be deactivated. blockers says what, for the client to show. */
export class OrgUnitInUseError extends DomainError {
  constructor(unit: string, blockers: readonly Blocker[]) {
    super({
      status: 409,
      code: 'org-unit-in-use',
      title: `This ${unit} is still in use`,
      detail: `It still has ${describe(blockers)}. Move, end, or remove them first.`,
      extensions: { blockers },
    });
  }
}

/** Work dates of recorded punches were computed in the site's timezone, so it is fixed once punches exist. */
export class SiteTimezoneLockedError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'site-timezone-locked',
      title: "This site's timezone can no longer change",
      detail:
        'Punches are already recorded at this site, and their work dates use its current timezone. To use another timezone, create a new site.',
    });
  }
}

export class OrgNameTakenError extends DomainError {
  constructor(unit: string) {
    super({
      status: 409,
      code: 'org-name-taken',
      title: `A ${unit} with this name already exists here`,
      detail: 'Names must be unique within the same parent. Choose another name.',
    });
  }
}
