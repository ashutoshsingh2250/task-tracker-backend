import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { writeAudits } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { Prisma } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { RolesService } from '../rbac/roles.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { invitationExpiry } from './invitation/invitation.js';
import { userSnapshot } from './user-views.js';
import { type UniqueUserField, UserFieldTakenError } from './users.errors.js';
import { UsersRepository, type UserRow } from './users.repository.js';

/** A user about to be created, with fields already cleaned (user-fields.ts) and units given by id. */
export interface UserDraft {
  id: string;
  email: string;
  name: string;
  employeeCode: string | null;
  phone: string | null;
  locale: string;
  timezone: string | null;
  siteId: string | null;
  departmentId: string | null;
  teamId: string | null;
  managerId: string | null;
}

export type DraftField = 'email' | 'employeeCode' | 'phone' | 'siteId' | 'departmentId' | 'teamId' | 'managerId';

/** invalid: 400. scope: 403 (the placement is outside the actor's users:write). taken: 409. */
export interface DraftIssue {
  index: number;
  field: DraftField;
  kind: 'invalid' | 'taken' | 'scope';
  message: string;
}

export type CreationSource = { source: 'api' } | { source: 'import'; importId: string };

const UNIQUE_FIELDS: readonly UniqueUserField[] = ['email', 'employeeCode', 'phone'];

const MISSING_UNIT: Record<'siteId' | 'departmentId' | 'teamId', string> = {
  siteId: 'Choose an active site in this tenant.',
  departmentId: 'Choose an active department in this tenant.',
  teamId: 'Choose an active team in this tenant.',
};

/** The unique field a failed insert or update collided on, when two writes raced past the checks. */
export function uniqueViolation(error: unknown): UserFieldTakenError | null {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') {
    return null;
  }
  const detail = JSON.stringify(error.meta ?? {});
  const field = (['employeeCode', 'email', 'phone'] as const).find((name) => detail.includes(name));
  return field ? new UserFieldTakenError(field) : null;
}

/**
 * Checks and creates new users for every creation path (the API and CSV import), so each one gets the same
 * rules: unique identifiers, live units locked FOR SHARE, an active manager, the actor's placement scope,
 * INVITED status with an invitation expiry, the default Employee role, and one audit entry per user.
 */
@Injectable()
export class UserWriter {
  constructor(
    private readonly repo: UsersRepository,
    private readonly scope: ScopeService,
    private readonly roles: RolesService,
    private readonly clock: Clock,
  ) {}

  async check(tx: TenantTransaction, access: Access, drafts: readonly UserDraft[]): Promise<DraftIssue[]> {
    const issues: DraftIssue[] = [];

    for (const field of UNIQUE_FIELDS) {
      const seen = new Map<string, number[]>();
      drafts.forEach((draft, index) => {
        const value = draft[field];
        if (value !== null) {
          seen.set(value, [...(seen.get(value) ?? []), index]);
        }
      });
      for (const indexes of seen.values()) {
        if (indexes.length > 1) {
          for (const index of indexes) {
            issues.push({ index, field, kind: 'invalid', message: 'Appears on more than one row of this file.' });
          }
        }
      }
    }

    const taken = await this.repo.takenIdentifiers(tx, {
      emails: drafts.map((d) => d.email),
      employeeCodes: drafts.flatMap((d) => (d.employeeCode ? [d.employeeCode] : [])),
      phones: drafts.flatMap((d) => (d.phone ? [d.phone] : [])),
    });
    drafts.forEach((draft, index) => {
      if (taken.emails.has(draft.email)) {
        issues.push({ index, field: 'email', kind: 'taken', message: 'Someone in this tenant already uses this email.' });
      }
      if (draft.employeeCode && taken.employeeCodes.has(draft.employeeCode)) {
        issues.push({ index, field: 'employeeCode', kind: 'taken', message: 'Someone in this tenant already has this employee code.' });
      }
      if (draft.phone && taken.phones.has(draft.phone)) {
        issues.push({ index, field: 'phone', kind: 'taken', message: 'Someone in this tenant already uses this phone number.' });
      }
    });

    const placements = new Map<string, Awaited<ReturnType<ScopeService['resolvePlacement']>>>();
    for (const [index, draft] of drafts.entries()) {
      const key = `${draft.siteId}|${draft.departmentId}|${draft.teamId}`;
      let resolved = placements.get(key);
      if (!resolved) {
        resolved = await this.scope.resolvePlacement(tx, draft.id, draft);
        placements.set(key, resolved);
      }
      for (const field of resolved.missing) {
        issues.push({ index, field, kind: 'invalid', message: MISSING_UNIT[field] });
      }
      if (resolved.missing.length === 0 && !this.scope.placementInScope(access, 'users:write', resolved.placement)) {
        issues.push({
          index,
          field: draft.siteId ? 'siteId' : draft.departmentId ? 'departmentId' : draft.teamId ? 'teamId' : 'siteId',
          kind: 'scope',
          message: 'You can only add people at sites, departments, and teams in your scope.',
        });
      }
    }

    const managerIds = [...new Set(drafts.flatMap((d) => (d.managerId ? [d.managerId] : [])))];
    const managers = await this.repo.lockPeople(tx, managerIds);
    drafts.forEach((draft, index) => {
      if (!draft.managerId) {
        return;
      }
      const status = managers.get(draft.managerId);
      if (!status) {
        issues.push({ index, field: 'managerId', kind: 'invalid', message: 'Choose a manager who exists in this tenant.' });
      } else if (status !== 'ACTIVE') {
        issues.push({ index, field: 'managerId', kind: 'invalid', message: 'The manager must be an active user.' });
      }
    });
    return issues.sort((a, b) => a.index - b.index);
  }

  /** Call after check found no issues, in the same transaction. */
  async insert(
    tx: TenantTransaction,
    ctx: AuthContext,
    drafts: readonly UserDraft[],
    origin: CreationSource,
    meta: RequestMeta,
  ): Promise<void> {
    const expiresAt = invitationExpiry(this.clock.now());
    const rows: UserRow[] = drafts.map((draft) => ({ ...draft, tenantId: ctx.tenantId, status: 'INVITED', invitationExpiresAt: expiresAt }));
    try {
      await this.repo.createUsers(tx, rows);
    } catch (error) {
      throw uniqueViolation(error) ?? error;
    }
    const assignments = await this.roles.assignDefaultRole(tx, ctx.tenantId, rows.map((row) => row.id));
    await writeAudits(
      tx,
      rows.map((row) => ({
        tenantId: ctx.tenantId,
        actorType: 'USER' as const,
        actorId: ctx.userId,
        action: 'user.created',
        entityType: 'User',
        entityId: row.id,
        after: {
          ...userSnapshot(row),
          invitationExpiresAt: expiresAt.toISOString(),
          defaultRole: { systemKey: 'EMPLOYEE', scope: 'SELF', assignmentId: assignments.get(row.id) ?? null },
          ...origin,
        },
        meta,
      })),
    );
  }
}
