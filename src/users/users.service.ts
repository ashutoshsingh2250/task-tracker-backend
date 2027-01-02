import { ShiftAssignmentsService } from '../attendance/shift-assignments.service.js';
import { RecomputeRequests } from '../attendance/recompute-requests.service.js';
import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { AuthRepository } from '../auth/auth.repository.js';
import { writeAudit, writeAudits } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { afterNameCursor, type Page, pageRequest, toPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { RolesService } from '../rbac/roles.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { UserAdminService } from '../rbac/user-admin.service.js';
import { AttemptLimiter } from '../rate-limit/attempt-limiter.js';
import { InvitationDispatcher, invitationExpiry } from './invitation/invitation.js';
import {
  cleanEmail,
  cleanEmployeeCode,
  cleanLocale,
  cleanPersonName,
  cleanPhone,
  cleanTimezone,
  FieldCollector,
} from './user-fields.js';
import { changedFields, fullView, limitedView, type FullUserView, userSnapshot, type UserView } from './user-views.js';
import { type DraftIssue, type UserDraft, uniqueViolation, UserWriter } from './user-writer.js';
import type { CreateUserDto, DeactivateUserDto, ListUsersQueryDto, UpdateUserDto } from './users.dto.js';
import {
  CannotDeactivateSelfError,
  PlacementInactiveError,
  UserFieldTakenError,
  UserHasReportsError,
  UserManagesTeamsError,
  UserStatusConflictError,
} from './users.errors.js';
import { type UserRecord, UsersRepository } from './users.repository.js';

const UPDATE_FIELDS = [
  'email',
  'name',
  'employeeCode',
  'phone',
  'locale',
  'timezone',
  'siteId',
  'departmentId',
  'teamId',
  'managerId',
] as const;

type Editable = Pick<UserDraft, (typeof UPDATE_FIELDS)[number]>;

/** The API's answer to issues for one user: every invalid field (400), then scope (403), then a taken field (409). */
function throwIssues(issues: readonly DraftIssue[]): void {
  const invalid = issues.filter((issue) => issue.kind === 'invalid');
  if (invalid.length > 0) {
    throw new RequestValidationError(invalid.map((issue) => ({ field: issue.field, messages: [issue.message] })));
  }
  const scope = issues.find((issue) => issue.kind === 'scope');
  if (scope) {
    throw new OutOfScopeError(scope.message);
  }
  const taken = issues.find((issue) => issue.kind === 'taken');
  if (taken) {
    throw new UserFieldTakenError(taken.field as 'email' | 'employeeCode' | 'phone');
  }
}

function editable(user: UserRecord): Editable {
  return {
    email: user.email,
    name: user.name,
    employeeCode: user.employeeCode,
    phone: user.phone,
    locale: user.locale,
    timezone: user.timezone,
    siteId: user.siteId,
    departmentId: user.departmentId,
    teamId: user.teamId,
    managerId: user.managerId,
  };
}

function snapshotOf(user: UserRecord): Prisma.InputJsonObject {
  return userSnapshot({ ...editable(user), status: user.status });
}

/** User administration (PROJECT_SPEC.md Sections 7.3 and 8.10). Every read and write goes through ScopeService. */
@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: UsersRepository,
    private readonly shifts: ShiftAssignmentsService,
    private readonly recompute: RecomputeRequests,
    private readonly writer: UserWriter,
    private readonly scope: ScopeService,
    private readonly roles: RolesService,
    private readonly accountAdmin: UserAdminService,
    private readonly authRepo: AuthRepository,
    private readonly limiter: AttemptLimiter,
    private readonly invitations: InvitationDispatcher,
    private readonly clock: Clock,
  ) {}

  private profileShift(userId: string, input: CreateUserDto | UpdateUserDto) {
    if (input.shiftId === undefined && input.effectiveFrom === undefined) return [];
    if (!input.shiftId || !input.effectiveFrom) {
      throw new RequestValidationError([{ field: 'effectiveFrom', messages: ['Choose a shift and its first work date together.'] }]);
    }
    return [{ userId, shiftId: input.shiftId, effectiveFrom: input.effectiveFrom }];
  }

  async create(ctx: AuthContext, access: Access, input: CreateUserDto, meta: RequestMeta): Promise<FullUserView> {
    const fields = new FieldCollector();
    const draft: UserDraft = {
      id: randomUUID(),
      email: fields.take('email', cleanEmail(input.email)),
      name: fields.take('name', cleanPersonName(input.name)),
      employeeCode: fields.take('employeeCode', cleanEmployeeCode(input.employeeCode)),
      phone: fields.take('phone', cleanPhone(input.phone)),
      locale: fields.take('locale', cleanLocale(input.locale)),
      timezone: fields.take('timezone', cleanTimezone(input.timezone)),
      siteId: input.siteId ?? null,
      departmentId: input.departmentId ?? null,
      teamId: input.teamId ?? null,
      managerId: input.managerId ?? null,
    };
    fields.throwIfAny();
    const user = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      throwIssues(await this.writer.check(tx, access, [draft]));
      await this.writer.insert(tx, ctx, [draft], { source: 'api' }, meta);
      await this.shifts.assignProfiles(tx, ctx, access, meta, this.profileShift(draft.id, input));
      return (await this.repo.findUser(tx, draft.id))!;
    });
    await this.sendInvitations(ctx.tenantId, [draft.id]);
    return fullView(user);
  }

  get(ctx: AuthContext, access: Access, userId: string): Promise<UserView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'users:read', userId);
      const user = await this.repo.findUser(tx, userId);
      if (!user) {
        throw new NotFoundError('User');
      }
      const full = await this.scope.usersInScope(tx, access, 'users:write', [userId]);
      return full.has(userId) ? fullView(user) : limitedView(user);
    });
  }

  /**
   * Users the actor reaches with users:read, by name. Department and manager filters, and email search, only
   * match users whose full profile the actor sees, so they reveal nothing the limited projection hides.
   */
  list(ctx: AuthContext, access: Access, query: ListUsersQueryDto): Promise<Page<UserView>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const readable = await this.scope.userWhere(tx, access, 'users:read');
      const writable = access.has('users:write') ? await this.scope.userWhere(tx, access, 'users:write') : null;
      const fullOnly = (clause: Prisma.UserWhereInput): Prisma.UserWhereInput => (writable ? { AND: [clause, writable] } : { id: { in: [] } });
      const and: Prisma.UserWhereInput[] = [readable, afterNameCursor(page.after)];
      if (query.shift) and.push(fullOnly(await this.shifts.peopleFilter(tx, access, query.shift)));
      if (query.status) and.push({ status: query.status });
      if (query.siteId) and.push({ siteId: query.siteId });
      if (query.teamId) and.push({ teamId: query.teamId });
      if (query.departmentId) and.push(fullOnly({ departmentId: query.departmentId }));
      if (query.managerId) {
        and.push(query.managerId === ctx.userId ? { managerId: ctx.userId } : fullOnly({ managerId: query.managerId }));
      }
      const q = query.q?.trim();
      if (q) {
        and.push({
          OR: [
            { name: { contains: q, mode: 'insensitive' } },
            { employeeCode: { contains: q, mode: 'insensitive' } },
            fullOnly({ email: { contains: q.toLowerCase() } }),
          ],
        });
      }
      const rows = await this.repo.listUsers(tx, { AND: and }, page.limit + 1);
      const full = await this.scope.usersInScope(tx, access, 'users:write', rows.slice(0, page.limit).map((row) => row.id));
      const shifts = await this.shifts.currentForPeople(tx, access, [...full]);
      return toPage(rows, page.limit, (row) => ({
        ...(full.has(row.id) ? fullView(row) : limitedView(row)),
        ...(shifts.has(row.id) ? { currentShift: shifts.get(row.id) } : {}),
      }));
    });
  }

  async update(ctx: AuthContext, access: Access, userId: string, input: UpdateUserDto, meta: RequestMeta): Promise<FullUserView> {
    const assignments = this.profileShift(userId, input);
    if (!assignments.length && UPDATE_FIELDS.every((field) => input[field] === undefined)) {
      throw new RequestValidationError([{ field: 'name', messages: [`Send at least one of: ${UPDATE_FIELDS.join(', ')}.`] }]);
    }
    const fields = new FieldCollector();
    const changes: Partial<Editable> = {};
    if (input.email !== undefined) changes.email = fields.take('email', cleanEmail(input.email));
    if (input.name !== undefined) changes.name = fields.take('name', cleanPersonName(input.name));
    if (input.employeeCode !== undefined) changes.employeeCode = fields.take('employeeCode', cleanEmployeeCode(input.employeeCode));
    if (input.phone !== undefined) changes.phone = fields.take('phone', cleanPhone(input.phone));
    if (input.locale !== undefined) changes.locale = fields.take('locale', cleanLocale(input.locale));
    if (input.timezone !== undefined) changes.timezone = fields.take('timezone', cleanTimezone(input.timezone));
    for (const field of ['siteId', 'departmentId', 'teamId', 'managerId'] as const) {
      if (input[field] !== undefined) changes[field] = input[field];
    }
    fields.throwIfAny();

    const result = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'users:write', userId);
      const current = await this.repo.findUser(tx, userId);
      if (!current) {
        throw new NotFoundError('User');
      }
      const before = editable(current);
      const next: Editable = { ...before, ...changes };
      const changed = changedFields({ ...before, status: current.status }, { ...next, status: current.status });
      if (changed.length === 0) {
        await this.shifts.assignProfiles(tx, ctx, access, meta, assignments, true);
        return fullView(current);
      }
      if (changed.includes('email') || changed.includes('phone')) {
        await this.accountAdmin.assertNoAdminPermissionsBeyond(tx, ctx, access, userId, 'change the sign-in email or phone of');
      }
      if (changed.includes('managerId')) {
        await this.repo.lockReportingLines(tx, ctx.tenantId);
        await this.assertManager(tx, userId, next.managerId);
      }
      if (changed.some((field) => field === 'siteId' || field === 'departmentId' || field === 'teamId')) {
        const { placement, missing } = await this.scope.resolvePlacement(tx, userId, next);
        if (missing.length > 0) {
          throw new RequestValidationError(missing.map((field) => ({ field, messages: ['Choose an active unit in this tenant.'] })));
        }
        this.scope.assertPlacementInScope(access, 'users:write', placement);
      }
      await this.assertIdentifiersFree(tx, userId, next, changed);

      let updated: UserRecord;
      try {
        updated = await this.repo.updateUser(
          tx,
          userId,
          Object.fromEntries(changed.map((field) => [field, next[field as keyof Editable]])),
        );
      } catch (error) {
        throw uniqueViolation(error) ?? error;
      }
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'user.updated',
        entityType: 'User',
        entityId: userId,
        before: snapshotOf(current),
        after: { ...snapshotOf(updated), changed },
        meta,
      });
      await this.shifts.assignProfiles(tx, ctx, access, meta, assignments, true);
      return fullView(updated);
    });
    if (assignments.length) await this.recompute.nudge(ctx.tenantId);
    return result;
  }

  /**
   * Stops a user from signing in: revokes every session and unused code. Refused for the last active Tenant
   * Admin (under the tenant lock, like removing the role), for oneself, while the user has active or invited
   * direct reports unless reassignReportsTo names an active user to take them over, and while the user manages
   * a live team unless reassignTeamsTo names its new manager.
   */
  deactivate(ctx: AuthContext, access: Access, userId: string, input: DeactivateUserDto, meta: RequestMeta): Promise<FullUserView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.roles.lockTenantAdmins(tx, ctx.tenantId);
      await this.scope.assertUser(tx, access, 'users:write', userId);
      if (userId === ctx.userId) {
        throw new CannotDeactivateSelfError();
      }
      await this.accountAdmin.assertNoAdminPermissionsBeyond(tx, ctx, access, userId, 'deactivate');
      await this.repo.lockReportingLines(tx, ctx.tenantId);
      const locked = await this.repo.lockUser(tx, userId);
      if (!locked) {
        throw new NotFoundError('User');
      }
      if (locked.status === 'DEACTIVATED') {
        throw new UserStatusConflictError('user-not-active', 'The user is already deactivated');
      }
      await this.roles.assertNotLastTenantAdminUser(tx, userId, locked.status);

      const reports = await this.repo.liveDirectReports(tx, userId);
      const teams = await this.repo.lockManagedTeams(tx, userId);
      const reassignTo = input.reassignReportsTo ?? null;
      const teamsTo = input.reassignTeamsTo ?? null;
      const teamRefs = teams.map((team) => ({ id: team.id, name: team.name }));
      if (reassignTo === null && reports.length > 0) {
        throw new UserHasReportsError(reports.length, teamsTo === null ? teamRefs : []);
      }
      if (teamsTo === null && teams.length > 0) {
        throw new UserManagesTeamsError(teamRefs);
      }
      if (reassignTo !== null) {
        await this.assertReassignTarget(tx, access, userId, reassignTo, reports);
      }
      if (teamsTo !== null) {
        await this.assertTeamsTarget(tx, access, userId, teamsTo, teams);
      }

      const before = (await this.repo.findUser(tx, userId))!;
      const now = this.clock.now();
      if (teamsTo !== null && teams.length > 0) {
        await this.repo.setTeamManager(
          tx,
          teams.map((team) => team.id),
          teamsTo,
        );
        await writeAudits(
          tx,
          teams.map((team) => ({
            tenantId: ctx.tenantId,
            actorType: 'USER' as const,
            actorId: ctx.userId,
            action: 'team.manager_reassigned',
            entityType: 'Team',
            entityId: team.id,
            before: { managerId: userId },
            after: { managerId: teamsTo, reason: 'manager_deactivated' },
            meta,
          })),
        );
      }
      if (reassignTo !== null && reports.length > 0) {
        await this.repo.setManager(tx, reports, reassignTo);
        await writeAudits(
          tx,
          reports.map((reportId) => ({
            tenantId: ctx.tenantId,
            actorType: 'USER' as const,
            actorId: ctx.userId,
            action: 'user.manager_reassigned',
            entityType: 'User',
            entityId: reportId,
            before: { managerId: userId },
            after: { managerId: reassignTo, reason: 'manager_deactivated' },
            meta,
          })),
        );
      }
      const updated = await this.repo.updateUser(tx, userId, { status: 'DEACTIVATED', invitationExpiresAt: null });
      await this.authRepo.closeActivePeriod(tx, userId, now);
      const sessionsRevoked = await this.authRepo.revokeSessions(tx, { userId }, now);
      await this.authRepo.supersedeOtps(tx, userId, 'PASSWORD_RESET', now);
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'user.deactivated',
        entityType: 'User',
        entityId: userId,
        before: snapshotOf(before),
        after: {
          ...snapshotOf(updated),
          sessionsRevoked,
          reportsReassigned: reassignTo ? reports.length : 0,
          reassignedTo: reassignTo,
          teamsReassigned: teamsTo ? teams.length : 0,
          teamsReassignedTo: teamsTo,
        },
        meta,
      });
      return fullView(updated);
    });
  }

  /** Back to ACTIVE, or to INVITED with a new invitation when the user never set a password. */
  async reactivate(ctx: AuthContext, access: Access, userId: string, meta: RequestMeta): Promise<FullUserView> {
    const user = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'users:write', userId);
      await this.accountAdmin.assertNoAdminPermissionsBeyond(tx, ctx, access, userId, 'reactivate');
      const locked = await this.repo.lockUser(tx, userId);
      if (!locked) {
        throw new NotFoundError('User');
      }
      if (locked.status !== 'DEACTIVATED') {
        throw new UserStatusConflictError('user-not-deactivated', 'The user is not deactivated');
      }
      const before = (await this.repo.findUser(tx, userId))!;
      const { missing } = await this.scope.resolvePlacement(tx, userId, before);
      const inactive: string[] = [...missing];
      if (before.managerId && (await this.repo.lockPeople(tx, [before.managerId])).get(before.managerId) !== 'ACTIVE') {
        inactive.push('managerId');
      }
      if (inactive.length > 0) {
        throw new PlacementInactiveError(inactive);
      }
      const status = locked.hasPassword ? 'ACTIVE' : 'INVITED';
      const now = this.clock.now();
      const updated = await this.repo.updateUser(tx, userId, {
        status,
        failedLoginCount: 0,
        lockedAt: null,
        invitationExpiresAt: status === 'INVITED' ? invitationExpiry(now) : null,
      });
      if (status === 'ACTIVE') {
        await this.authRepo.openActivePeriod(tx, ctx.tenantId, userId, now);
      }
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'user.reactivated',
        entityType: 'User',
        entityId: userId,
        before: snapshotOf(before),
        after: { ...snapshotOf(updated), invitationExpiresAt: updated.invitationExpiresAt?.toISOString() ?? null },
        meta,
      });
      return updated;
    });
    if (user.status === 'INVITED') {
      await this.sendInvitations(ctx.tenantId, [userId]);
    }
    return fullView(user);
  }

  /** A new invitation email with a fresh expiry. Limited per invited user (INVITATION_LIMIT per hour). */
  async resendInvitation(ctx: AuthContext, access: Access, userId: string, meta: RequestMeta): Promise<{ invitationExpiresAt: string }> {
    const expiresAt = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'users:write', userId);
      const locked = await this.repo.lockUser(tx, userId);
      if (!locked) {
        throw new NotFoundError('User');
      }
      if (locked.status !== 'INVITED') {
        throw new UserStatusConflictError('user-not-invited', 'Only invited users get invitations');
      }
      await this.limiter.consume('invitation', [`invitation:${ctx.tenantId}:${userId}`]);
      const before = (await this.repo.findUser(tx, userId))!;
      const invitationExpiresAt = invitationExpiry(this.clock.now());
      await this.repo.updateUser(tx, userId, { invitationExpiresAt });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'user.invitation_resent',
        entityType: 'User',
        entityId: userId,
        before: { invitationExpiresAt: before.invitationExpiresAt?.toISOString() ?? null },
        after: { invitationExpiresAt: invitationExpiresAt.toISOString() },
        meta,
      });
      return invitationExpiresAt;
    });
    await this.sendInvitations(ctx.tenantId, [userId]);
    return { invitationExpiresAt: expiresAt.toISOString() };
  }

  /**
   * After the commit, so no email announces a user that rolled back. This only queues (in bulk); the worker
   * sends, with limited concurrency. The users stand if queueing fails, and an administrator resends.
   */
  async sendInvitations(tenantId: string, userIds: readonly string[]): Promise<void> {
    const failed = await this.invitations.dispatchMany(userIds.map((userId) => ({ tenantId, userId })));
    for (const { userId } of failed) {
      this.logger.error(`Invitation for user ${userId} not queued`);
    }
  }

  /** A manager must be an active user, not the user, and not anyone below the user (that would be a loop). */
  private async assertManager(tx: TenantTransaction, userId: string, managerId: string | null): Promise<void> {
    if (managerId === null) {
      return;
    }
    const invalid = (message: string) => new RequestValidationError([{ field: 'managerId', messages: [message] }]);
    if (managerId === userId) {
      throw invalid('A user cannot report to themselves.');
    }
    const status = (await this.repo.lockPeople(tx, [managerId])).get(managerId);
    if (!status) {
      throw invalid('Choose a manager who exists in this tenant.');
    }
    if (status !== 'ACTIVE') {
      throw invalid('The manager must be an active user.');
    }
    if ((await this.repo.reportsBelow(tx, userId)).has(managerId)) {
      throw invalid('This manager reports to the user, directly or indirectly. That would make a loop.');
    }
  }

  /** The new manager for a deactivated user's reports: active, not the user, not below them, and the actor can edit every report. */
  private async assertReassignTarget(
    tx: TenantTransaction,
    access: Access,
    userId: string,
    targetId: string,
    reports: readonly string[],
  ): Promise<void> {
    const invalid = (message: string) => new RequestValidationError([{ field: 'reassignReportsTo', messages: [message] }]);
    if (targetId === userId) {
      throw invalid('Choose someone other than the user being deactivated.');
    }
    const status = (await this.repo.lockPeople(tx, [targetId])).get(targetId);
    if (status !== 'ACTIVE') {
      throw invalid('Choose an active user in this tenant.');
    }
    if ((await this.repo.reportsBelow(tx, userId)).has(targetId)) {
      throw invalid('This person reports to the user, directly or indirectly. That would make a loop.');
    }
    const editable = await this.scope.usersInScope(tx, access, 'users:write', reports);
    if (reports.some((reportId) => !editable.has(reportId))) {
      throw new OutOfScopeError('Some of the reports are outside your scope. Ask an administrator who reaches them.');
    }
  }

  /** The new manager of a deactivated user's teams: active, not the user, and the actor can edit every team (org:write). */
  private async assertTeamsTarget(
    tx: TenantTransaction,
    access: Access,
    userId: string,
    targetId: string,
    teams: readonly { id: string; departmentId: string | null }[],
  ): Promise<void> {
    const invalid = (message: string) => new RequestValidationError([{ field: 'reassignTeamsTo', messages: [message] }]);
    if (targetId === userId) {
      throw invalid('Choose someone other than the user being deactivated.');
    }
    if ((await this.repo.lockPeople(tx, [targetId])).get(targetId) !== 'ACTIVE') {
      throw invalid('Choose an active user in this tenant.');
    }
    for (const team of teams) {
      this.scope.assertOrgWrite(access, await this.scope.teamUnit(tx, team));
    }
  }

  private async assertIdentifiersFree(tx: TenantTransaction, userId: string, next: Editable, changed: string[]): Promise<void> {
    const ask = (field: 'email' | 'employeeCode' | 'phone') => (changed.includes(field) && next[field] ? [next[field]] : []);
    const taken = await this.repo.takenIdentifiers(tx, { emails: ask('email'), employeeCodes: ask('employeeCode'), phones: ask('phone') }, userId);
    if (taken.emails.size > 0) throw new UserFieldTakenError('email');
    if (taken.employeeCodes.size > 0) throw new UserFieldTakenError('employeeCode');
    if (taken.phones.size > 0) throw new UserFieldTakenError('phone');
  }
}
