import type { RoleScope } from '../generated/prisma/client.js';
import type { Permission } from './permissions.js';
import type { SystemRoleKey } from './system-roles.js';

/** One role assignment of the actor, with the role's catalog permissions. */
export interface Grant {
  assignmentId: string;
  roleId: string;
  roleName: string;
  systemKey: SystemRoleKey | null;
  scope: RoleScope;
  scopeId: string | null;
  permissions: readonly Permission[];
}

/** Where a user sits in the organization, for scope checks. */
export interface UserPlacement {
  id: string;
  siteId: string | null;
  legalEntityId: string | null;
  departmentId: string | null;
  /** The user's department followed by its ancestors; empty without a department. */
  departmentPath: readonly string[];
  teamId: string | null;
}

/** The target of a role assignment, with the parents a broader scope can cover. */
export interface ScopeTarget {
  scope: RoleScope;
  scopeId: string | null;
  /** For a SITE target: the site's legal entity. */
  legalEntityId?: string | null;
  /** For a DEPARTMENT target: the department and its ancestors. For a TEAM target: the team's department and its ancestors. */
  departmentPath?: readonly string[];
}

/** A legal entity, site, department, or team, with the parents a broader grant can cover. */
export type OrgUnit =
  | { kind: 'LEGAL_ENTITY'; id: string }
  | { kind: 'SITE'; id: string; legalEntityId: string | null }
  /** departmentPath: the department itself, then its ancestors. */
  | { kind: 'DEPARTMENT'; id: string; departmentPath: readonly string[] }
  /** departmentPath: the team's department, then its ancestors; empty without a department. */
  | { kind: 'TEAM'; id: string; departmentPath: readonly string[] };

export type OrgUnitKind = OrgUnit['kind'];

export const SCOPES_WITHOUT_TARGET: ReadonlySet<RoleScope> = new Set(['TENANT', 'SELF', 'REPORTS']);

/**
 * The actor's effective grants for one request. Loaded inside withTenant on every request (no cache), so a
 * revoked role stops working on the next request.
 */
export class Access {
  constructor(
    readonly userId: string,
    readonly tenantId: string,
    readonly grants: readonly Grant[],
  ) {}

  has(permission: Permission): boolean {
    return this.grants.some((grant) => grant.permissions.includes(permission));
  }

  grantsFor(permission: Permission): Grant[] {
    return this.grants.filter((grant) => grant.permissions.includes(permission));
  }

  hasAtTenant(permission: Permission): boolean {
    return this.grantsFor(permission).some((grant) => grant.scope === 'TENANT');
  }

  permissions(): Permission[] {
    return [...new Set(this.grants.flatMap((grant) => grant.permissions))].sort();
  }
}

/**
 * Whether one grant reaches a user. reportIds are the actor's direct and indirect reports; they are only
 * needed for REPORTS grants.
 */
export function grantCoversUser(
  grant: Grant,
  actorId: string,
  user: UserPlacement,
  reportIds: ReadonlySet<string>,
): boolean {
  switch (grant.scope) {
    case 'TENANT':
      return true;
    case 'LEGAL_ENTITY':
      return user.legalEntityId !== null && user.legalEntityId === grant.scopeId;
    case 'SITE':
      return user.siteId !== null && user.siteId === grant.scopeId;
    case 'DEPARTMENT':
      return grant.scopeId !== null && user.departmentPath.includes(grant.scopeId);
    case 'TEAM':
      return user.teamId !== null && user.teamId === grant.scopeId;
    case 'SELF':
      return user.id === actorId;
    case 'REPORTS':
      return reportIds.has(user.id);
  }
}

/**
 * Whether a grant reaches an org unit through the org tree: a legal entity covers its sites, and a department
 * covers its subdepartments and their teams. SELF and REPORTS grants reach no unit this way (see
 * ScopeService.orgVisibility for what they let a user read).
 */
export function grantCoversUnit(grant: Grant, unit: OrgUnit): boolean {
  switch (grant.scope) {
    case 'TENANT':
      return true;
    case 'LEGAL_ENTITY':
      return (
        (unit.kind === 'LEGAL_ENTITY' && unit.id === grant.scopeId) ||
        (unit.kind === 'SITE' && unit.legalEntityId !== null && unit.legalEntityId === grant.scopeId)
      );
    case 'SITE':
      return unit.kind === 'SITE' && unit.id === grant.scopeId;
    case 'DEPARTMENT':
      return (
        (unit.kind === 'DEPARTMENT' || unit.kind === 'TEAM') && grant.scopeId !== null && unit.departmentPath.includes(grant.scopeId)
      );
    case 'TEAM':
      return unit.kind === 'TEAM' && unit.id === grant.scopeId;
    case 'SELF':
    case 'REPORTS':
      return false;
  }
}

/**
 * Whether a grant is at least as broad as an assignment target, so its holder may assign or remove a role
 * there. A SELF target is covered when the grant reaches the assignee. A REPORTS target follows the
 * assignee's reporting line, which can lead anywhere, so only a TENANT grant covers it.
 */
export function grantCoversTarget(grant: Grant, target: ScopeTarget, assigneeCovered: boolean): boolean {
  if (grant.scope === 'TENANT') {
    return true;
  }
  switch (target.scope) {
    case 'TENANT':
    case 'REPORTS':
      return false;
    case 'SELF':
      return assigneeCovered;
    case 'LEGAL_ENTITY':
      return grant.scope === 'LEGAL_ENTITY' && grant.scopeId === target.scopeId;
    case 'SITE':
      return (
        (grant.scope === 'SITE' && grant.scopeId === target.scopeId) ||
        (grant.scope === 'LEGAL_ENTITY' && target.legalEntityId != null && grant.scopeId === target.legalEntityId)
      );
    case 'DEPARTMENT': {
      const path = target.departmentPath ?? [target.scopeId];
      return grant.scope === 'DEPARTMENT' && grant.scopeId !== null && path.includes(grant.scopeId);
    }
    case 'TEAM':
      return (
        (grant.scope === 'TEAM' && grant.scopeId === target.scopeId) ||
        (grant.scope === 'DEPARTMENT' && grant.scopeId !== null && (target.departmentPath ?? []).includes(grant.scopeId))
      );
  }
}
