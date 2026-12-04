import type { Prisma, UserStatus } from '../generated/prisma/client.js';
import type { UserRecord, UserRow } from './users.repository.js';

export interface UnitRef {
  id: string;
  name: string;
}

/** What users:read shows a manager: no email, phone, consent, or MFA status (docs/DECISIONS.md). */
export interface LimitedUserView {
  view: 'limited';
  id: string;
  name: string;
  employeeCode: string | null;
  status: UserStatus;
  site: UnitRef | null;
  team: UnitRef | null;
}

/** The full profile, for actors whose users:write reaches the user. */
export interface FullUserView extends Omit<LimitedUserView, 'view'> {
  view: 'full';
  email: string;
  phone: string | null;
  locale: string;
  timezone: string | null;
  department: UnitRef | null;
  manager: UnitRef | null;
  hasPassword: boolean;
  locked: boolean;
  mfaEnabled: boolean;
  consentVersion: string | null;
  consentAt: string | null;
  invitationExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type UserView = LimitedUserView | FullUserView;

/** A deactivated unit shows as absent. */
function unit(record: { id: string; name: string; deletedAt: Date | null } | null): UnitRef | null {
  return record && !record.deletedAt ? { id: record.id, name: record.name } : null;
}

export function limitedView(user: UserRecord): LimitedUserView {
  return {
    view: 'limited',
    id: user.id,
    name: user.name,
    employeeCode: user.employeeCode,
    status: user.status,
    site: unit(user.site),
    team: unit(user.team),
  };
}

export function fullView(user: UserRecord): FullUserView {
  return {
    ...limitedView(user),
    view: 'full',
    email: user.email,
    phone: user.phone,
    locale: user.locale,
    timezone: user.timezone,
    department: unit(user.department),
    manager: user.manager,
    hasPassword: user.passwordHash !== null,
    locked: user.lockedAt !== null,
    mfaEnabled: user.mfaEnabledAt !== null,
    consentVersion: user.consentVersion,
    consentAt: user.consentAt?.toISOString() ?? null,
    invitationExpiresAt: user.invitationExpiresAt?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
    updatedAt: user.updatedAt.toISOString(),
  };
}

export const REDACTED = '[redacted]';

/** Name, email, and phone are personal data, and audit rows can never be erased, so they are only marked. */
const PERSONAL_FIELDS = ['name', 'email', 'phone'] as const;
const AUDITED_FIELDS = [
  'name',
  'email',
  'phone',
  'employeeCode',
  'status',
  'locale',
  'timezone',
  'siteId',
  'departmentId',
  'teamId',
  'managerId',
] as const;

type AuditedUser = Pick<UserRow, (typeof AUDITED_FIELDS)[number]>;

/** Audit snapshot of a user (PROJECT_SPEC.md Section 8.9: sensitive fields redacted). */
export function userSnapshot(user: AuditedUser): Prisma.InputJsonObject {
  const snapshot: Record<string, string | null> = {};
  for (const field of AUDITED_FIELDS) {
    const value = user[field];
    snapshot[field] = (PERSONAL_FIELDS as readonly string[]).includes(field) && value !== null ? REDACTED : value;
  }
  return snapshot;
}

/** The audited fields that differ, including personal ones whose values the snapshots hide. */
export function changedFields(before: AuditedUser, after: AuditedUser): string[] {
  return AUDITED_FIELDS.filter((field) => before[field] !== after[field]);
}
