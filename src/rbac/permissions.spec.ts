import { describe, expect, it } from 'vitest';
import { isPermission, PERMISSIONS } from './permissions.js';
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLES } from './system-roles.js';

/** PROJECT_SPEC.md Section 7.2, Phase 1. */
const SPEC_KEYS = [
  'users:read',
  'users:write',
  'attendance:read',
  'attendance:write',
  'attendance:approve',
  'attendance:export',
  'attendance:configure',
  'geofences:write',
  'tasks:read',
  'tasks:write',
  'tasks:assign',
  'leave:read',
  'leave:approve',
  'timesheets:read',
  'timesheets:approve',
  'reports:read',
  'reports:export',
  'roles:manage',
  'audit:read',
  'settings:write',
  'billing:manage',
  'org:read',
  'org:write',
];

describe('permission catalog', () => {
  it('holds exactly the Phase 1 keys from the spec, as resource:action', () => {
    expect([...PERMISSIONS].sort()).toEqual([...SPEC_KEYS].sort());
    for (const key of PERMISSIONS) {
      expect(key).toMatch(/^[a-z]+:[a-z]+$/);
    }
  });

  it('recognizes only catalog keys', () => {
    expect(isPermission('users:read')).toBe(true);
    expect(isPermission('users:delete')).toBe(false);
    expect(isPermission('')).toBe(false);
  });
});

describe('system roles', () => {
  it('defines the five roles from Section 7.1 once each', () => {
    expect(SYSTEM_ROLES.map((role) => role.key)).toEqual([...SYSTEM_ROLE_KEYS]);
    expect(SYSTEM_ROLES.map((role) => role.name)).toEqual(['Tenant Admin', 'HR Admin', 'Site Admin', 'Manager', 'Employee']);
  });

  it('references only catalog keys, without duplicates', () => {
    for (const role of SYSTEM_ROLES) {
      expect(role.permissions.every(isPermission)).toBe(true);
      expect(new Set(role.permissions).size).toBe(role.permissions.length);
    }
  });

  it('gives Tenant Admin everything and keeps role management with Tenant Admin alone', () => {
    const tenantAdmin = SYSTEM_ROLES.find((role) => role.key === 'TENANT_ADMIN')!;
    expect([...tenantAdmin.permissions].sort()).toEqual([...PERMISSIONS].sort());
    const others = SYSTEM_ROLES.filter((role) => role.key !== 'TENANT_ADMIN');
    for (const key of ['roles:manage', 'settings:write', 'billing:manage', 'audit:read'] as const) {
      expect(others.filter((role) => role.permissions.includes(key))).toEqual([]);
    }
  });

  it('lets Tenant Admin and HR Admin change org structure, and Site Admin and Manager only read it', () => {
    const holders = (key: 'org:read' | 'org:write') =>
      SYSTEM_ROLES.filter((role) => role.permissions.includes(key)).map((role) => role.key);
    expect(holders('org:read')).toEqual(['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER']);
    expect(holders('org:write')).toEqual(['TENANT_ADMIN', 'HR_ADMIN']);
  });

  it('lets Tenant Admin and HR Admin configure attendance, and Tenant Admin and Site Admin write geofences', () => {
    const holders = (key: 'attendance:configure' | 'geofences:write') =>
      SYSTEM_ROLES.filter((role) => role.permissions.includes(key)).map((role) => role.key);
    expect(holders('attendance:configure')).toEqual(['TENANT_ADMIN', 'HR_ADMIN']);
    expect(holders('geofences:write')).toEqual(['TENANT_ADMIN', 'SITE_ADMIN']);
  });
});
