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

  /** Checks that the actor reaches one user with this permission, and returns where the user sits. */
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

  async departmentUnit(tx: TenantTransaction, departmentId: string): Promise<OrgUnit & { kind: 'DEPARTMENT' }> {
    return { kind: 'DEPARTMENT', id: departmentId, departmentPath: await this.repo.departmentPath(tx, departmentId) };
  }

  async teamUnit(tx: TenantTransaction, team: { id: string; departmentId: string | null }): Promise<OrgUnit & { kind: 'TEAM' }> {
    const departmentPath = team.departmentId ? await this.repo.departmentPath(tx, team.departmentId) : [];
    return { kind: 'TEAM', id: team.id, departmentPath };
  }

  /** Checks that the actor can change this unit with org:write. SELF and REPORTS grants never can. */
  assertOrgWrite(access: Access, unit: OrgUnit): void {
    const grants = this.requireGrants(access, 'org:write');
    if (!grants.some((grant) => grantCoversUnit(grant, unit))) {
      throw new OutOfScopeError('You can only change org structure in your scope.');
    }
  }

  /** Creating, moving, and deactivating units changes the tree itself, so it needs org:write at tenant scope. */
  assertOrgWriteAtTenant(access: Access, action: string): void {
    this.requireGrants(access, 'org:write');
    if (!access.hasAtTenant('org:write')) {
      throw new OutOfScopeError(`${action} needs org:write at tenant scope.`);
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

function scopeIdsOf(grants: readonly Grant[], scope: RoleScope): string[] {
  return grants.filter((grant) => grant.scope === scope && grant.scopeId !== null).map((grant) => grant.scopeId!);
}

function invalidScopeId(message: string): RequestValidationError {
  return new RequestValidationError([{ field: 'scopeId', messages: [message] }]);
}
