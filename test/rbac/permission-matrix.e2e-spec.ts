import { randomUUID } from 'node:crypto';
import { DiscoveryModule } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLES, type SystemRoleKey } from '../../src/rbac/system-roles.js';
import type { Permission } from '../../src/rbac/permissions.js';
import { REPORT_STORAGE } from '../../src/reports/export-storage.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { type RegisteredRoute, registeredRoutes } from '../support/routes.js';
import { apiGet, apiPatch, apiRequest, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

type Subject = SystemRoleKey | 'NO_ROLE';
const SUBJECTS: Subject[] = [...SYSTEM_ROLE_KEYS, 'NO_ROLE'];

/** Who holds each key, stated outright so a change to the role definitions shows up here. */
const EXPECTED_HOLDERS: Record<string, Subject[]> = {
  'roles:manage': ['TENANT_ADMIN'],
  'users:read': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER'],
  'users:write': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN'],
  'tasks:read': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER', 'EMPLOYEE'],
  'tasks:write': ['TENANT_ADMIN', 'SITE_ADMIN', 'MANAGER', 'EMPLOYEE'],
  'tasks:assign': ['TENANT_ADMIN', 'SITE_ADMIN', 'MANAGER'],
  'org:read': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER'],
  'org:write': ['TENANT_ADMIN', 'HR_ADMIN'],
  'attendance:read': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER', 'EMPLOYEE'],
  'attendance:write': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'EMPLOYEE'],
  'attendance:approve': ['TENANT_ADMIN', 'HR_ADMIN', 'SITE_ADMIN', 'MANAGER'],
  'attendance:configure': ['TENANT_ADMIN', 'HR_ADMIN'],
  'geofences:write': ['TENANT_ADMIN', 'SITE_ADMIN'],
  'settings:write': ['TENANT_ADMIN'],
  'leave:read': ['TENANT_ADMIN', 'HR_ADMIN', 'MANAGER', 'EMPLOYEE'],
  'leave:approve': ['TENANT_ADMIN', 'HR_ADMIN', 'MANAGER'],
  'timesheets:read': ['TENANT_ADMIN', 'HR_ADMIN', 'MANAGER', 'EMPLOYEE'],
  'timesheets:approve': ['TENANT_ADMIN', 'HR_ADMIN', 'MANAGER'],
  'audit:read': ['TENANT_ADMIN'],
};

function heldBy(subject: Subject): readonly Permission[] {
  return subject === 'NO_ROLE' ? [] : SYSTEM_ROLES.find((role) => role.key === subject)!.permissions;
}

/** Fills route parameters with ids that do not exist, so an allowed request stops at 400 or 404, never a write. */
function concretePath(route: RegisteredRoute): string {
  return route.path.replace(/:[A-Za-z]+/g, () => randomUUID());
}

describe('Permission matrix: every system role against every route', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let routes: RegisteredRoute[];
  let tenantId: string;
  const cookies = {} as Record<Subject, string>;

  beforeAll(async () => {
    t = await createTestApp({ imports: [DiscoveryModule], overrides: [{ token: REPORT_STORAGE, value: { available: true, presignView: () => Promise.resolve('https://storage.test/export'), upload: () => Promise.resolve() } }] });
    owner = ownerClient();
    const tenant = await seedTenant(owner);
    tenantId = tenant.id;
    for (const subject of SUBJECTS) {
      const { cookie } = await seedSignedInUser(owner, t.server, tenant, subject === 'NO_ROLE' ? undefined : subject);
      cookies[subject] = cookie;
    }
    routes = registeredRoutes(t.app);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('covers at least the admin and org structure routes', () => {
    const permissionRoutes = routes.filter((route) => route.access.kind === 'permission');
    expect(permissionRoutes.length).toBeGreaterThanOrEqual(30);
    const orgRoutes = permissionRoutes.filter((route) => /^\/(legal-entities|sites|departments|teams|org-tree)(\/:[A-Za-z]+)?$/.test(route.path));
    expect(orgRoutes).toHaveLength(21);
  });

  it('guards the attendance configuration routes: reads with org:read, writes with the configuration keys', () => {
    const attendanceRoutes = routes
      .filter((route) => /^\/(attendance-policy|shifts|shift-assignments|holidays)\b|^\/sites\/:siteId\/(geofences|attendance-policy)\b/.test(route.path))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(attendanceRoutes).toEqual(
      [
        'GET /attendance-policy org:read',
        'PATCH /attendance-policy settings:write',
        'GET /sites/:siteId/attendance-policy org:read',
        'PATCH /sites/:siteId/attendance-policy attendance:configure',
        'GET /sites/:siteId/geofences org:read',
        'POST /sites/:siteId/geofences geofences:write',
        'GET /sites/:siteId/geofences/:geofenceId org:read',
        'PATCH /sites/:siteId/geofences/:geofenceId geofences:write',
        'DELETE /sites/:siteId/geofences/:geofenceId geofences:write',
        'GET /shifts org:read',
        'POST /shifts attendance:configure',
        'GET /shifts/:shiftId org:read',
        'PATCH /shifts/:shiftId attendance:configure',
        'DELETE /shifts/:shiftId attendance:configure',
        'GET /shift-assignments attendance:read',
        'POST /shift-assignments attendance:configure',
        'POST /shift-assignments/bulk attendance:configure',
        'PATCH /shift-assignments/:assignmentId attendance:configure',
        'DELETE /shift-assignments/:assignmentId attendance:configure',
        'GET /holidays org:read',
        'POST /holidays attendance:configure',
        'GET /holidays/:holidayId org:read',
        'PATCH /holidays/:holidayId attendance:configure',
        'DELETE /holidays/:holidayId attendance:configure',
      ].sort(),
    );
  });

  it('guards the punch and own-request routes with attendance:write (self only), views with attendance:read, and decisions, reviews, and maps with attendance:approve', () => {
    const punchRoutes = routes
      .filter((route) => route.path.startsWith('/attendance/'))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(punchRoutes).toEqual(
      [
        'POST /attendance/punch attendance:write',
        'POST /attendance/punches/sync attendance:write',
        'POST /attendance/selfie-uploads attendance:write',
        'POST /attendance/regularization-requests attendance:write',
        'GET /attendance/regularization-requests/mine attendance:write',
        'POST /attendance/regularization-requests/:requestId/cancel attendance:write',
        'GET /attendance/regularization-requests/pending attendance:approve',
        'POST /attendance/regularization-requests/:requestId/approve attendance:approve',
        'POST /attendance/regularization-requests/:requestId/reject attendance:approve',
        'GET /attendance/live-board attendance:read',
        'GET /attendance/me/schedule attendance:read',
        'GET /attendance/register attendance:read',
        'GET /attendance/flagged-punches attendance:approve',
        'POST /attendance/punches/:punchId/review attendance:approve',
        'GET /attendance/punches/:punchId/selfie attendance:read',
        'GET /attendance/day-map attendance:approve',
      ].sort(),
    );
  });

  it('guards the task routes: reads and watching with tasks:read, writes with tasks:write, and statuses with settings:write', () => {
    const taskRoutes = routes
      .filter((route) => /^\/(tasks|task-statuses)\b/.test(route.path))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(taskRoutes).toEqual(
      [
        'GET /task-statuses tasks:read',
        'POST /task-statuses settings:write',
        'PATCH /task-statuses/:statusId settings:write',
        'DELETE /task-statuses/:statusId settings:write',
        'POST /tasks tasks:write',
        'GET /tasks tasks:read',
        'GET /tasks/mine tasks:read',
        'GET /tasks/board tasks:read',
        'GET /tasks/board/:statusId tasks:read',
        'GET /tasks/:taskId tasks:read',
        'PATCH /tasks/:taskId tasks:write',
        'POST /tasks/:taskId/move tasks:write',
        'DELETE /tasks/:taskId tasks:write',
        'POST /tasks/:taskId/restore tasks:write',
        'GET /tasks/:taskId/activity tasks:read',
        'GET /tasks/:taskId/watchers tasks:read',
        'POST /tasks/:taskId/watchers tasks:read',
        'DELETE /tasks/:taskId/watchers/:userId tasks:read',
        'POST /tasks/:taskId/comments tasks:read',
        'GET /tasks/:taskId/comments tasks:read',
        'PATCH /tasks/comments/:commentId tasks:read',
        'DELETE /tasks/comments/:commentId tasks:read',
        'POST /tasks/:taskId/attachments/url tasks:read',
        'GET /tasks/:taskId/attachments tasks:read',
        'DELETE /tasks/attachments/:attachmentId tasks:read',
      ].sort(),
    );
  });

  it('guards the timesheets routes: entries and the week with timesheets:read, decisions and the pending queue with timesheets:approve, and settings with settings:write', () => {
    const timesheetRoutes = routes
      .filter((route) => route.path.startsWith('/time-entries') || route.path.startsWith('/timesheets'))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(timesheetRoutes).toEqual(
      [
        'POST /time-entries timesheets:read',
        'PATCH /time-entries/:entryId timesheets:read',
        'DELETE /time-entries/:entryId timesheets:read',
        'GET /timesheets/week timesheets:read',
        'POST /timesheets/submit timesheets:read',
        'GET /timesheets/settings timesheets:read',
        'PATCH /timesheets/settings settings:write',
        'GET /timesheets/pending timesheets:approve',
        'GET /timesheets/utilization timesheets:read',
        'POST /timesheets/:userId/approve timesheets:approve',
        'POST /timesheets/:userId/reject timesheets:approve',
      ].sort(),
    );
  });

  it('guards audit log and export routes with tenant-wide audit:read', () => {
    const auditRoutes = routes
      .filter((route) => route.path.startsWith('/audit-logs'))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(auditRoutes).toEqual([
      'GET /audit-logs audit:read',
      'GET /audit-logs/exports audit:read',
      'GET /audit-logs/exports/:exportId audit:read',
      'POST /audit-logs/exports audit:read',
    ].sort());
  });

  it('guards notification self-service routes for any authenticated user and failures for settings:write', () => {
    const notificationRoutes = routes
      .filter((route) => route.path.startsWith('/notifications'))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(notificationRoutes).toEqual([
      'DELETE /notifications/push-subscriptions any-authenticated',
      'GET /notifications any-authenticated',
      'GET /notifications/admin/failures settings:write',
      'GET /notifications/preferences any-authenticated',
      'GET /notifications/push/config any-authenticated',
      'PATCH /notifications/:id/read any-authenticated',
      'PATCH /notifications/preferences any-authenticated',
      'PUT /notifications/push-subscriptions any-authenticated',
    ].sort());
  });

  it('guards the user admin routes with users:read and users:write, and leaves the self-service ones to any signed-in user', () => {
    const userRoutes = routes
      .filter((route) => route.path === '/users' || route.path.startsWith('/users/'))
      .map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access.kind === 'permission' ? route.access.permissions.join('+') : route.access.kind}`)
      .sort();
    expect(userRoutes).toEqual(
      [
        'GET /users users:read',
        'POST /users users:write',
        'GET /users/:userId users:read',
        'PATCH /users/:userId users:write',
        'POST /users/:userId/deactivate users:write',
        'POST /users/:userId/reactivate users:write',
        'POST /users/:userId/invitation users:write',
        'GET /users/import/template users:write',
        'POST /users/import/dry-run users:write',
        'POST /users/import/apply users:write',
        'POST /users/import/error-report users:write',
        'GET /users/directory any-authenticated',
        'GET /users/me/context any-authenticated',
        'PATCH /users/me any-authenticated',
      ].sort(),
    );
  });

  const reachesExactlyItsRoutes = async (subject: Subject) => {
    const outcomes: string[] = [];
    const mismatches: string[] = [];
    for (const route of routes) {
      if (route.access.kind !== 'permission') {
        continue;
      }
      const allowed = route.access.permissions.every((permission) => heldBy(subject).includes(permission));
      const response = await apiRequest(t.server, route.method, concretePath(route)).set('Cookie', cookies[subject]).send({});
      const denied = response.status === 403 && bodyOf<{ type: string }>(response).type.endsWith(':permission-denied');
      outcomes.push(`${route.method.toUpperCase()} ${route.path} -> ${response.status}`);
      if (allowed === denied || response.status >= 500) {
        mismatches.push(`${route.method.toUpperCase()} ${route.path}: expected ${allowed ? 'allowed' : 'denied'}, got ${response.status}`);
      }
    }
    expect(mismatches).toEqual([]);
    expect(outcomes.length).toBeGreaterThan(0);
  };

  it.each(SUBJECTS.filter((subject) => subject !== 'SITE_ADMIN'))(
    '%s reaches exactly the permission routes its role allows',
    reachesExactlyItsRoutes,
    15_000,
  );

  // Site Admin passes the permission check on most routes, so each request reaches the scope checks and the database.
  it('SITE_ADMIN reaches exactly the permission routes its role allows', () => reachesExactlyItsRoutes('SITE_ADMIN'), 15_000);

  it.each(Object.entries(EXPECTED_HOLDERS))('only the expected roles hold %s', async (permission, subjects) => {
    expect(SUBJECTS.filter((subject) => heldBy(subject).includes(permission as Permission))).toEqual(subjects);
    const seeded = await runInTenant(owner, tenantId, (tx) =>
      tx.role.findMany({ where: { isSystem: true, permissions: { some: { permission } } }, select: { systemKey: true } }),
    );
    expect(seeded.map((r) => r.systemKey).sort()).toEqual(subjects.filter((s) => s !== 'NO_ROLE').sort());
  });

  it.each(SUBJECTS)('%s can use the self-service routes', async (subject) => {
    await apiGet(t.server, '/auth/session').set('Cookie', cookies[subject]).expect(200);
    await apiGet(t.server, '/auth/me').set('Cookie', cookies[subject]).expect(200);
    await apiGet(t.server, '/users/directory').set('Cookie', cookies[subject]).expect(200);
    await apiGet(t.server, '/users/me/context').set('Cookie', cookies[subject]).expect(200);
    await apiPatch(t.server, '/users/me').set('Cookie', cookies[subject]).send({ locale: 'en' }).expect(200);
  });
});
