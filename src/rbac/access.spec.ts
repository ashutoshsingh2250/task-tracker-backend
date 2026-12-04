import { describe, expect, it } from 'vitest';
import type { RoleScope } from '../generated/prisma/client.js';
import {
  Access,
  type Grant,
  grantCoversTarget,
  grantCoversUnit,
  grantCoversUser,
  type OrgUnit,
  type ScopeTarget,
  type UserPlacement,
} from './access.js';
import type { Permission } from './permissions.js';

const ACTOR = 'actor';

function grant(scope: RoleScope, scopeId: string | null = null, permissions: Permission[] = ['users:read']): Grant {
  return { assignmentId: 'a', roleId: 'r', roleName: 'Role', systemKey: null, scope, scopeId, permissions };
}

const user: UserPlacement = {
  id: 'u1',
  siteId: 'site-1',
  legalEntityId: 'le-1',
  departmentId: 'dept-1',
  departmentPath: ['dept-1', 'dept-root'],
  teamId: 'team-1',
};
const unplaced: UserPlacement = { id: 'u2', siteId: null, legalEntityId: null, departmentId: null, departmentPath: [], teamId: null };

describe('grantCoversUser', () => {
  it.each([
    ['TENANT', null, true],
    ['LEGAL_ENTITY', 'le-1', true],
    ['LEGAL_ENTITY', 'le-2', false],
    ['SITE', 'site-1', true],
    ['SITE', 'site-2', false],
    ['DEPARTMENT', 'dept-1', true],
    ['DEPARTMENT', 'dept-root', true],
    ['DEPARTMENT', 'dept-2', false],
    ['TEAM', 'team-1', true],
    ['TEAM', 'team-2', false],
  ] as const)('%s %s reaches the user: %s', (scope, scopeId, expected) => {
    expect(grantCoversUser(grant(scope, scopeId), ACTOR, user, new Set())).toBe(expected);
  });

  it('never matches a null placement against a scoped grant', () => {
    for (const scope of ['LEGAL_ENTITY', 'SITE', 'DEPARTMENT', 'TEAM'] as const) {
      expect(grantCoversUser(grant(scope, null), ACTOR, unplaced, new Set())).toBe(false);
    }
  });

  it('reaches only the actor with SELF', () => {
    expect(grantCoversUser(grant('SELF'), ACTOR, { ...unplaced, id: ACTOR }, new Set())).toBe(true);
    expect(grantCoversUser(grant('SELF'), ACTOR, user, new Set())).toBe(false);
  });

  it('reaches only reports with REPORTS', () => {
    expect(grantCoversUser(grant('REPORTS'), ACTOR, user, new Set(['u1']))).toBe(true);
    expect(grantCoversUser(grant('REPORTS'), ACTOR, user, new Set(['u9']))).toBe(false);
  });
});

describe('grantCoversTarget', () => {
  const site: ScopeTarget = { scope: 'SITE', scopeId: 'site-1', legalEntityId: 'le-1' };
  const team: ScopeTarget = { scope: 'TEAM', scopeId: 'team-1', departmentPath: ['dept-1', 'dept-root'] };
  const subDepartment: ScopeTarget = { scope: 'DEPARTMENT', scopeId: 'dept-1', departmentPath: ['dept-1', 'dept-root'] };

  it('lets a tenant grant cover every target', () => {
    for (const target of [site, team, { scope: 'TENANT', scopeId: null }, { scope: 'REPORTS', scopeId: null }] as ScopeTarget[]) {
      expect(grantCoversTarget(grant('TENANT'), target, false)).toBe(true);
    }
  });

  it('covers a site from the same site or its legal entity only', () => {
    expect(grantCoversTarget(grant('SITE', 'site-1'), site, true)).toBe(true);
    expect(grantCoversTarget(grant('SITE', 'site-2'), site, true)).toBe(false);
    expect(grantCoversTarget(grant('LEGAL_ENTITY', 'le-1'), site, true)).toBe(true);
    expect(grantCoversTarget(grant('LEGAL_ENTITY', 'le-2'), site, true)).toBe(false);
    expect(grantCoversTarget(grant('TEAM', 'team-1'), site, true)).toBe(false);
  });

  it('covers a team from the same team or a department above it only', () => {
    expect(grantCoversTarget(grant('TEAM', 'team-1'), team, true)).toBe(true);
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-1'), team, true)).toBe(true);
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-root'), team, true)).toBe(true);
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-2'), team, true)).toBe(false);
    expect(grantCoversTarget(grant('SITE', 'site-1'), team, true)).toBe(false);
  });

  it('covers a department from itself or an ancestor, never from a subdepartment', () => {
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-1'), subDepartment, true)).toBe(true);
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-root'), subDepartment, true)).toBe(true);
    const root: ScopeTarget = { scope: 'DEPARTMENT', scopeId: 'dept-root', departmentPath: ['dept-root'] };
    expect(grantCoversTarget(grant('DEPARTMENT', 'dept-1'), root, true)).toBe(false);
  });

  it('does not let a narrower grant cover a broader target', () => {
    expect(grantCoversTarget(grant('SITE', 'site-1'), { scope: 'LEGAL_ENTITY', scopeId: 'le-1' }, true)).toBe(false);
    expect(grantCoversTarget(grant('TEAM', 'team-1'), { scope: 'DEPARTMENT', scopeId: 'dept-1' }, true)).toBe(false);
    expect(grantCoversTarget(grant('LEGAL_ENTITY', 'le-1'), { scope: 'TENANT', scopeId: null }, true)).toBe(false);
  });

  it('covers a SELF target when the grant reaches the assignee, and a REPORTS target only from tenant scope', () => {
    expect(grantCoversTarget(grant('SITE', 'site-1'), { scope: 'SELF', scopeId: null }, true)).toBe(true);
    expect(grantCoversTarget(grant('SITE', 'site-1'), { scope: 'SELF', scopeId: null }, false)).toBe(false);
    expect(grantCoversTarget(grant('SITE', 'site-1'), { scope: 'REPORTS', scopeId: null }, true)).toBe(false);
  });
});

describe('grantCoversUnit', () => {
  const entity: OrgUnit = { kind: 'LEGAL_ENTITY', id: 'le-1' };
  const site: OrgUnit = { kind: 'SITE', id: 'site-1', legalEntityId: 'le-1' };
  const looseSite: OrgUnit = { kind: 'SITE', id: 'site-2', legalEntityId: null };
  const department: OrgUnit = { kind: 'DEPARTMENT', id: 'dept-1', departmentPath: ['dept-1', 'dept-root'] };
  const team: OrgUnit = { kind: 'TEAM', id: 'team-1', departmentPath: ['dept-1', 'dept-root'] };
  const looseTeam: OrgUnit = { kind: 'TEAM', id: 'team-2', departmentPath: [] };
  const all = [entity, site, looseSite, department, team, looseTeam];
  const covered = (g: Grant) => all.filter((unit) => grantCoversUnit(g, unit)).map((unit) => unit.id);

  it('reaches every unit from tenant scope', () => {
    expect(covered(grant('TENANT'))).toEqual(all.map((unit) => unit.id));
  });

  it('reaches a legal entity and its sites from legal entity scope', () => {
    expect(covered(grant('LEGAL_ENTITY', 'le-1'))).toEqual(['le-1', 'site-1']);
  });

  it('reaches only the site from site scope', () => {
    expect(covered(grant('SITE', 'site-1'))).toEqual(['site-1']);
  });

  it('reaches a department, its subdepartments, and their teams from department scope', () => {
    expect(covered(grant('DEPARTMENT', 'dept-root'))).toEqual(['dept-1', 'team-1']);
    expect(covered(grant('DEPARTMENT', 'dept-1'))).toEqual(['dept-1', 'team-1']);
    expect(covered(grant('DEPARTMENT', 'dept-9'))).toEqual([]);
  });

  it('reaches only the team from team scope, and nothing from SELF or REPORTS', () => {
    expect(covered(grant('TEAM', 'team-1'))).toEqual(['team-1']);
    expect(covered(grant('SELF'))).toEqual([]);
    expect(covered(grant('REPORTS'))).toEqual([]);
  });
});

describe('Access', () => {
  const access = new Access(ACTOR, 'tenant', [
    grant('TEAM', 'team-1', ['users:read', 'attendance:read']),
    grant('TENANT', null, ['attendance:read']),
  ]);

  it('answers permission questions across grants', () => {
    expect(access.has('users:read')).toBe(true);
    expect(access.has('users:write')).toBe(false);
    expect(access.hasAtTenant('attendance:read')).toBe(true);
    expect(access.hasAtTenant('users:read')).toBe(false);
    expect(access.grantsFor('attendance:read')).toHaveLength(2);
    expect(access.permissions()).toEqual(['attendance:read', 'users:read']);
  });
});
