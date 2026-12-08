/**
 * The permission catalog (PROJECT_SPEC.md Section 7.2). Keys are resource:action. A role can only
 * reference keys listed here; later phases add keys here first.
 */
export const PERMISSIONS = [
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
] as const;

export type Permission = (typeof PERMISSIONS)[number];

const CATALOG: ReadonlySet<string> = new Set(PERMISSIONS);

export function isPermission(value: string): value is Permission {
  return CATALOG.has(value);
}
