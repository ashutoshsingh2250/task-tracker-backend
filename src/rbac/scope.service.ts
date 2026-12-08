import { Injectable } from '@nestjs/common';
import { RequestValidationError } from '../common/problems.js';
import type { Prisma, RoleScope } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import {
  type Access,
  type Grant,
  grantCoversTarget,
  grantCoversUnit,
  grantCoversUser,
  type OrgUnit,
  SCOPES_WITHOUT_TARGET,
  type ScopeTarget,
  type UserPlacement,
} from './access.js';
import { OrgVisibility } from './org-visibility.js';
import type { Permission } from './permissions.js';
import { NotFoundError, OutOfScopeError, PermissionDeniedError } from './rbac.errors.js';
import { RbacRepository } from './rbac.repository.js';

/**
 * The one place scope is checked (PROJECT_SPEC.md Section 7.3). Services call userWhere for every list of
 * user-owned data and assertUser before every read or write of one user's data. Org structure services
 * call orgVisibility for reads and assertOrgWrite or assertOrgWriteAtTenant for writes.
 */
@Injectable()
export class ScopeService {
  constructor(private readonly repo: RbacRepository) {}

  /** A Prisma filter for the users the actor reaches with this permission. Throws if the actor lacks it. */
  async userWhere(tx: TenantTransaction, access: Access, permission: Permission): Promise<Prisma.UserWhereInput> {
    const grants = this.requireGrants(access, permission);
    if (grants.some((grant) => grant.scope === 'TENANT')) {
      return {};
    }
    const reportIds = await this.reportIdsFor(tx, access, grants);
    const departmentIds = await this.repo.departmentSubtree(tx, scopeIdsOf(grants, 'DEPARTMENT'));
    const clauses = grants.map((grant): Prisma.UserWhereInput => {
      switch (grant.scope) {
        case 'LEGAL_ENTITY':
          return { site: { legalEntityId: grant.scopeId } };
        case 'SITE':
          return { siteId: grant.scopeId };
        case 'DEPARTMENT':
          return { departmentId: { in: departmentIds } };
        case 'TEAM':
          return { teamId: grant.scopeId };
        case 'SELF':
          return { id: access.userId };
        case 'REPORTS':
          return { id: { in: [...reportIds] } };
        case 'TENANT':
          return {};
      }
    });
    return { OR: clauses };
  }

  /** Active users whose assignment grants a permission over the subject user. */
  async usersWithPermissionCoveringUser(tx: TenantTransaction, permission: Permission, subjectUserId: string): Promise<Prisma.UserWhereInput> {
    const assignments = await this.repo.assignmentsForPermission(tx, permission);
    const userIds = [...new Set(assignments.map((assignment) => assignment.userId))];
    const placements = await this.repo.placementsOf(tx, [...userIds, subjectUserId]);
    const byId = new Map(placements.map((placement) => [placement.id, placement]));
    const covered = new Set<string>();
    for (const assignment of assignments) {
      const actor = byId.get(assignment.userId);
      const subject = byId.get(subjectUserId);
      if (!actor || !subject) continue;
      const reports = assignment.scope === 'REPORTS' ? new Set(await this.repo.reportIds(tx, assignment.userId)) : new Set<string>();
      if (grantCoversUser({ ...assignment, roleName: assignment.role.name, roleId: assignment.role.id, assignmentId: assignment.id, systemKey: assignment.role.systemKey as Grant['systemKey'], permissions: assignment.role.permissions.map((item) => item.permission as Permission) }, assignment.userId, subject, reports)) covered.add(assignment.userId);
    }
    return { id: { in: [...covered] } };
  }

  async assertUser(
    tx: TenantTransaction,
    access: Access,
    permission: Permission,
    userId: string,
  ): Promise<UserPlacement & { status: string }> {
    const grants = this.requireGrants(access, permission);
    const user = await this.repo.userPlacement(tx, userId);
    if (!user) {
      throw new NotFoundError('User');
    }
    const reportIds = await this.reportIdsFor(tx, access, grants);
    if (!grants.some((grant) => grantCoversUser(grant, access.userId, user, reportIds))) {
      throw new OutOfScopeError();
    }
    return user;
  }

  /**
   * Where a user would sit with these units, for placement checks. Each unit must be live; the finders hold a
   * share lock on it until the transaction ends, so it cannot be deactivated under the new placement. Returns
   * the fields whose unit is missing or deactivated.
   */
  async resolvePlacement(
    tx: TenantTransaction,
    userId: string,
    input: PlacementInput,
  ): Promise<{ placement: UserPlacement; missing: PlacementField[] }> {
    const missing: PlacementField[] = [];
    let legalEntityId: string | null = null;
    if (input.siteId) {
      const site = await this.repo.findSite(tx, input.siteId);
      if (site) {
        legalEntityId = site.legalEntityId;
      } else {
        missing.push('siteId');
      }
    }
    let departmentPath: string[] = [];
    if (input.departmentId) {
      if (await this.repo.findDepartment(tx, input.departmentId)) {
        departmentPath = await this.repo.departmentPath(tx, input.departmentId);
      } else {
        missing.push('departmentId');
      }
    }
    if (input.teamId && !(await this.repo.findTeam(tx, input.teamId))) {
      missing.push('teamId');
    }
    return {
      placement: {
        id: userId,
        siteId: input.siteId,
        legalEntityId,
        departmentId: input.departmentId,
        departmentPath,
        teamId: input.teamId,
      },
      missing,
    };
  }

  /**
   * Whether the actor may put a user at this placement. Only grants on the org tree count: a SELF or REPORTS
   * grant follows people, not places, so it never covers a new placement.
   */
  placementInScope(access: Access, permission: Permission, placement: UserPlacement): boolean {
    return this.requireGrants(access, permission).some(
      (grant) => grant.scope !== 'SELF' && grant.scope !== 'REPORTS' && grantCoversUser(grant, access.userId, placement, new Set()),
    );
  }

  assertPlacementInScope(access: Access, permission: Permission, placement: UserPlacement): void {
    if (!this.placementInScope(access, permission, placement)) {
      throw new OutOfScopeError('You can only place people at sites, departments, and teams in your scope.');
    }
  }

  /**
   * Everyone the actor reaches with the permission, for one SQL filter: `all` at tenant scope, otherwise the
   * user ids. Nobody when the actor lacks it.
   */
  async reach(tx: TenantTransaction, access: Access, permission: Permission): Promise<UserReach> {
    if (!access.has(permission)) {
      return { all: false, userIds: [] };
    }
    if (access.hasAtTenant(permission)) {
      return { all: true, userIds: [] };
    }
    return { all: false, userIds: await this.repo.userIdsWhere(tx, await this.userWhere(tx, access, permission)) };
  }

  /** Whether the actor reaches this user with the permission. False when the actor lacks it. */
  async covers(tx: TenantTransaction, access: Access, permission: Permission, userId: string): Promise<boolean> {
    return (await this.usersInScope(tx, access, permission, [userId])).has(userId);
  }

  /** Of these users, the ones the actor reaches with the permission. Empty when the actor lacks it. */
  async usersInScope(tx: TenantTransaction, access: Access, permission: Permission, userIds: readonly string[]): Promise<Set<string>> {
    if (userIds.length === 0 || !access.has(permission)) {
      return new Set();
    }
    return new Set(await this.repo.userIdsMatching(tx, userIds, await this.userWhere(tx, access, permission)));
  }

  /** Loads the parents of an assignment target and checks that it exists in the tenant. */
  async resolveTarget(tx: TenantTransaction, scope: RoleScope, scopeId: string | null): Promise<ScopeTarget> {
    if (SCOPES_WITHOUT_TARGET.has(scope)) {
      if (scopeId !== null) {
        throw invalidScopeId(`Leave scopeId empty for scope ${scope}.`);
      }
      return { scope, scopeId: null };
    }
    if (scopeId === null) {
      throw invalidScopeId(`Choose the ${scope.toLowerCase().replace('_', ' ')} for this role.`);
    }
    const target = await this.lookupTarget(tx, scope, scopeId);
    if (!target) {
      throw invalidScopeId('The scope target does not exist.');
    }
    return target;
  }

  /** For an existing assignment: the target with its parents, or just the ids if the target is gone. */
  async describeTarget(tx: TenantTransaction, scope: RoleScope, scopeId: string | null): Promise<ScopeTarget> {
    if (scopeId === null) {
      return { scope, scopeId };
    }
    return (await this.lookupTarget(tx, scope, scopeId)) ?? { scope, scopeId };
  }

  private async lookupTarget(tx: TenantTransaction, scope: RoleScope, scopeId: string): Promise<ScopeTarget | null> {
    switch (scope) {
      case 'LEGAL_ENTITY':
        return (await this.repo.findLegalEntity(tx, scopeId)) ? { scope, scopeId } : null;
      case 'SITE': {
        const site = await this.repo.findSite(tx, scopeId);
        return site ? { scope, scopeId, legalEntityId: site.legalEntityId } : null;
      }
      case 'DEPARTMENT':
        return (await this.repo.findDepartment(tx, scopeId))
          ? { scope, scopeId, departmentPath: await this.repo.departmentPath(tx, scopeId) }
          : null;
      case 'TEAM': {
        const team = await this.repo.findTeam(tx, scopeId);
        if (!team) {
          return null;
        }
        return { scope, scopeId, departmentPath: team.departmentId ? await this.repo.departmentPath(tx, team.departmentId) : [] };
      }
      default:
        return null;
    }
  }

  /**
   * The org units the actor can read with org:read. Tenant, legal entity, site, department, and team grants
   * reach units through the org tree (grantCoversUnit). SELF and REPORTS grants reach the site, department,
   * and team where the actor or their reports are placed, so a manager can see their team's structure.
   */
  async orgVisibility(tx: TenantTransaction, access: Access): Promise<OrgVisibility> {
    const grants = this.requireGrants(access, 'org:read');
    if (grants.some((grant) => grant.scope === 'TENANT')) {
      return OrgVisibility.everything();
    }
    const departmentGrantIds = await this.repo.departmentSubtree(tx, scopeIdsOf(grants, 'DEPARTMENT'));
    const placedUserIds = [
      ...(grants.some((grant) => grant.scope === 'SELF') ? [access.userId] : []),
      ...(await this.reportIdsFor(tx, access, grants)),
    ];
    const placements = placedUserIds.length > 0 ? await this.repo.placementsOf(tx, placedUserIds) : [];
    const present = (ids: (string | null)[]) => ids.filter((id): id is string => id !== null);
    return new OrgVisibility(
      false,
      new Set(scopeIdsOf(grants, 'LEGAL_ENTITY')),
      new Set([...scopeIdsOf(grants, 'SITE'), ...present(placements.map((p) => p.siteId))]),
      new Set(scopeIdsOf(grants, 'LEGAL_ENTITY')),
      new Set([...departmentGrantIds, ...present(placements.map((p) => p.departmentId))]),
      new Set([...scopeIdsOf(grants, 'TEAM'), ...present(placements.map((p) => p.teamId))]),
      new Set(departmentGrantIds),
    );
  }

  /** A department and every department under it, the way a DEPARTMENT grant covers them. */
  departmentSubtree(tx: TenantTransaction, departmentId: string): Promise<string[]> {
    return this.repo.departmentSubtree(tx, [departmentId]);
  }

  async departmentUnit(tx: TenantTransaction, departmentId: string): Promise<OrgUnit & { kind: 'DEPARTMENT' }> {
    return { kind: 'DEPARTMENT', id: departmentId, departmentPath: await this.repo.departmentPath(tx, departmentId) };
  }

  async teamUnit(tx: TenantTransaction, team: { id: string; departmentId: string | null }): Promise<OrgUnit & { kind: 'TEAM' }> {
    const departmentPath = team.departmentId ? await this.repo.departmentPath(tx, team.departmentId) : [];
    return { kind: 'TEAM', id: team.id, departmentPath };
  }

  /** Checks that the actor can change this unit with org:write. SELF and REPORTS grants never can. */
  assertOrgWrite(access: Access, unit: OrgUnit): void {
    this.assertUnitWrite(access, 'org:write', unit, 'You can only change org structure in your scope.');
  }

  /** Creating, moving, and deactivating units changes the tree itself, so it needs org:write at tenant scope. */
  assertOrgWriteAtTenant(access: Access, action: string): void {
    this.assertAtTenant(access, 'org:write', action);
  }

  /** Checks that a grant of this permission covers the unit. SELF and REPORTS grants never cover a unit. */
  assertUnitWrite(access: Access, permission: Permission, unit: OrgUnit, message: string): void {
    const grants = this.requireGrants(access, permission);
    if (!grants.some((grant) => grantCoversUnit(grant, unit))) {
      throw new OutOfScopeError(message);
    }
  }

  /** For changes that apply to the whole tenant. */
  assertAtTenant(access: Access, permission: Permission, action: string): void {
    this.requireGrants(access, permission);
    if (!access.hasAtTenant(permission)) {
      throw new OutOfScopeError(`${action} needs ${permission} at tenant scope.`);
    }
  }

  /**
   * Escalation rules (Section 7.3): the actor needs roles:manage reaching the assignee and the target, and
   * must hold every permission of the role at a scope that covers the target.
   */
  async assertCanAssign(
    tx: TenantTransaction,
    access: Access,
    assignee: UserPlacement,
    target: ScopeTarget,
    rolePermissions: readonly Permission[],
  ): Promise<void> {
    const manageGrants = this.requireGrants(access, 'roles:manage');
    const reportIds = await this.reportIdsFor(tx, access, access.grants);
    const reaches = (grant: Grant) => grantCoversUser(grant, access.userId, assignee, reportIds);
    const covers = (grant: Grant) => grantCoversTarget(grant, target, reaches(grant));

    if (!manageGrants.some((grant) => reaches(grant) && covers(grant))) {
      throw new OutOfScopeError('You can only manage roles for people and places in your scope.');
    }
    const missing = rolePermissions.filter((permission) => !access.has(permission));
    if (missing.length > 0) {
      throw new PermissionDeniedError(`You can only grant permissions you hold. Missing: ${missing.join(', ')}.`);
    }
    const uncovered = rolePermissions.filter((permission) => !access.grantsFor(permission).some(covers));
    if (uncovered.length > 0) {
      throw new OutOfScopeError(`You hold these permissions only at a narrower scope: ${uncovered.join(', ')}.`);
    }
  }

  private requireGrants(access: Access, permission: Permission): Grant[] {
    const grants = access.grantsFor(permission);
    if (grants.length === 0) {
      throw new PermissionDeniedError();
    }
    return grants;
  }

  private async reportIdsFor(tx: TenantTransaction, access: Access, grants: readonly Grant[]): Promise<Set<string>> {
    if (!grants.some((grant) => grant.scope === 'REPORTS')) {
      return new Set();
    }
    return new Set(await this.repo.reportIds(tx, access.userId));
  }
}

export type PlacementField = 'siteId' | 'departmentId' | 'teamId';

/** Who a permission reaches: everyone in the tenant, or these users. */
export interface UserReach {
  all: boolean;
  userIds: string[];
}

export interface PlacementInput {
  siteId: string | null;
  departmentId: string | null;
  teamId: string | null;
}

function scopeIdsOf(grants: readonly Grant[], scope: RoleScope): string[] {
  return grants.filter((grant) => grant.scope === scope && grant.scopeId !== null).map((grant) => grant.scopeId!);
}

function invalidScopeId(message: string): RequestValidationError {
  return new RequestValidationError([{ field: 'scopeId', messages: [message] }]);
}
