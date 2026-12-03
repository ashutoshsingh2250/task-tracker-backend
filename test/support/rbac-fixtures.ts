import { randomUUID } from 'node:crypto';
import type { App } from 'supertest/types.js';
import type { PrismaClient, RoleScope } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import type { Permission } from '../../src/rbac/permissions.js';
import type { SystemRoleKey } from '../../src/rbac/system-roles.js';
import { seedUser, TEST_PASSWORD } from './auth-fixtures.js';
import { apiPost, sessionCookieFrom } from './test-app.js';

/** Fictional organization: one legal entity with two sites, one department with two teams. */
export async function seedOrg(owner: PrismaClient, tenantId: string) {
  const tag = randomUUID().slice(0, 8);
  return runInTenant(owner, tenantId, async (tx) => {
    const legalEntity = await tx.legalEntity.create({ data: { tenantId, name: `Entity ${tag}` } });
    const otherEntity = await tx.legalEntity.create({ data: { tenantId, name: `Other entity ${tag}` } });
    const site = (name: string, legalEntityId: string) =>
      tx.site.create({ data: { tenantId, name: `${name} ${tag}`, timezone: 'Asia/Kolkata', legalEntityId } });
    const siteX = await site('Site X', legalEntity.id);
    const siteY = await site('Site Y', otherEntity.id);
    const department = await tx.department.create({ data: { tenantId, name: `Operations ${tag}` } });
    const teamA = await tx.team.create({ data: { tenantId, name: `Team A ${tag}`, departmentId: department.id } });
    const teamB = await tx.team.create({ data: { tenantId, name: `Team B ${tag}` } });
    return { legalEntity, otherEntity, siteX, siteY, department, teamA, teamB };
  });
}

export function systemRoleId(owner: PrismaClient, tenantId: string, key: SystemRoleKey): Promise<string> {
  return runInTenant(owner, tenantId, async (tx) => (await tx.role.findFirstOrThrow({ where: { systemKey: key } })).id);
}

export function createCustomRole(owner: PrismaClient, tenantId: string, permissions: Permission[]): Promise<string> {
  return runInTenant(owner, tenantId, async (tx) => {
    const role = await tx.role.create({
      data: {
        tenantId,
        name: `Custom ${randomUUID().slice(0, 8)}`,
        permissions: { create: permissions.map((permission) => ({ tenantId, permission })) },
      },
    });
    return role.id;
  });
}

export async function assignRole(
  owner: PrismaClient,
  tenantId: string,
  userId: string,
  role: SystemRoleKey | { roleId: string },
  scope: RoleScope = 'TENANT',
  scopeId: string | null = null,
): Promise<string> {
  const roleId = typeof role === 'string' ? await systemRoleId(owner, tenantId, role) : role.roleId;
  return runInTenant(owner, tenantId, async (tx) => {
    const assignment = await tx.roleAssignment.create({ data: { tenantId, userId, roleId, scope, scopeId } });
    return assignment.id;
  });
}

export function placeUser(
  owner: PrismaClient,
  tenantId: string,
  userId: string,
  data: { siteId?: string | null; departmentId?: string | null; teamId?: string | null; managerId?: string | null },
) {
  return runInTenant(owner, tenantId, (tx) => tx.user.update({ where: { id: userId }, data }));
}

/** Signs in and returns the Cookie header for later requests. */
export async function signIn(server: App, tenantSlug: string, email: string): Promise<string> {
  const response = await apiPost(server, '/auth/login').send({ tenantSlug, identifier: email, password: TEST_PASSWORD }).expect(200);
  return sessionCookieFrom(response).header;
}

/** A user with one role, signed in. */
export async function seedSignedInUser(
  owner: PrismaClient,
  server: App,
  tenant: { id: string; slug: string },
  role?: SystemRoleKey | { roleId: string },
  scope: RoleScope = 'TENANT',
  scopeId: string | null = null,
) {
  const user = await seedUser(owner, tenant.id);
  const assignmentId = role ? await assignRole(owner, tenant.id, user.id, role, scope, scopeId) : null;
  return { user, assignmentId, cookie: await signIn(server, tenant.slug, user.email) };
}
