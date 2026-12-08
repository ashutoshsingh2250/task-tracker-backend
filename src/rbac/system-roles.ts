import { type Permission, PERMISSIONS } from './permissions.js';

export const SYSTEM_ROLE_KEYS = ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER', 'EMPLOYEE'] as const;
export type SystemRoleKey = (typeof SYSTEM_ROLE_KEYS)[number];

export interface SystemRoleDefinition {
  key: SystemRoleKey;
  name: string;
  description: string;
  permissions: readonly Permission[];
}

/** The five roles seeded in every tenant (Section 7.1). They are immutable; tenants edit copies. */
export const SYSTEM_ROLES: readonly SystemRoleDefinition[] = [
  {
    key: 'TENANT_ADMIN',
    name: 'Tenant Admin',
    description: 'Everything in the tenant, including settings, roles, and billing.',
    permissions: PERMISSIONS,
  },
  {
    key: 'HR_ADMIN',
    name: 'HR Admin',
    description: 'People, org structure, attendance, leave, and reports.',
    permissions: [
      'users:read',
      'users:write',
      'org:read',
      'org:write',
      'attendance:read',
      'attendance:write',
      'attendance:approve',
      'attendance:export',
      'attendance:configure',
      'tasks:read',
      'leave:read',
      'leave:approve',
      'reports:read',
      'reports:export',
      'timesheets:read',
      'timesheets:approve',
    ],
  },
  {
    key: 'SITE_ADMIN',
    name: 'Site Admin',
    description: 'People, attendance, geofences, and tasks at the assigned sites.',
    permissions: [
      'users:read',
      'users:write',
      'org:read',
      'attendance:read',
      'attendance:write',
      'attendance:approve',
      'geofences:write',
      'tasks:read',
      'tasks:write',
      'tasks:assign',
      'reports:read',
    ],
  },
  {
    key: 'MANAGER',
    name: 'Manager',
    description: 'Attendance, leave, and tasks for the people in scope.',
    permissions: [
      'users:read',
      'org:read',
      'attendance:read',
      'attendance:approve',
      'tasks:read',
      'tasks:write',
      'tasks:assign',
      'leave:read',
      'leave:approve',
      'timesheets:read',
      'timesheets:approve',
      'reports:read',
    ],
  },
  {
    key: 'EMPLOYEE',
    name: 'Employee',
    description: 'Their own attendance, tasks, and leave.',
    permissions: ['attendance:read', 'attendance:write', 'tasks:read', 'tasks:write', 'leave:read', 'timesheets:read'],
  },
];

export function systemRole(key: SystemRoleKey): SystemRoleDefinition {
  return SYSTEM_ROLES.find((role) => role.key === key)!;
}
