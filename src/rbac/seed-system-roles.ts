import { writeAudit } from '../audit/audit.repository.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { SYSTEM_ROLE_KEYS, SYSTEM_ROLES, type SystemRoleKey } from './system-roles.js';

export interface SeedSystemRolesResult {
  created: SystemRoleKey[];
  updated: SystemRoleKey[];
  roleIds: Record<SystemRoleKey, string>;
}

/**
 * Creates the five system roles in a tenant, or brings existing ones in line with SYSTEM_ROLES. Idempotent.
 * Runs inside runInTenant for the tenant (owner role for tenant:create and roles:sync). Every change is
 * audited as SYSTEM in the same transaction.
 */
export async function seedSystemRoles(tx: TenantTransaction, tenantId: string): Promise<SeedSystemRolesResult> {
  const existing = await tx.role.findMany({
    where: { systemKey: { in: [...SYSTEM_ROLE_KEYS] } },
    select: { id: true, systemKey: true, name: true, description: true, permissions: { select: { permission: true } } },
  });
  const result: SeedSystemRolesResult = { created: [], updated: [], roleIds: {} as Record<SystemRoleKey, string> };

  for (const definition of SYSTEM_ROLES) {
    const wanted = [...definition.permissions].sort();
    const current = existing.find((role) => role.systemKey === definition.key);
    if (!current) {
      const role = await tx.role.create({
        data: {
          tenantId,
          name: definition.name,
          description: definition.description,
          isSystem: true,
          systemKey: definition.key,
          permissions: { create: wanted.map((permission) => ({ tenantId, permission })) },
        },
        select: { id: true },
      });
      await writeAudit(tx, {
        tenantId,
        actorType: 'SYSTEM',
        action: 'role.created',
        entityType: 'Role',
        entityId: role.id,
        after: { name: definition.name, systemKey: definition.key, isSystem: true, permissions: wanted, source: 'seed' },
      });
      result.created.push(definition.key);
      result.roleIds[definition.key] = role.id;
      continue;
    }

    result.roleIds[definition.key] = current.id;
    const had = current.permissions.map((p) => p.permission).sort();
    const unchanged =
      current.name === definition.name &&
      current.description === definition.description &&
      JSON.stringify(had) === JSON.stringify(wanted);
    if (unchanged) {
      continue;
    }
    await tx.role.update({
      where: { id: current.id },
      data: { name: definition.name, description: definition.description, isSystem: true },
    });
    await tx.rolePermission.deleteMany({ where: { roleId: current.id, permission: { notIn: wanted } } });
    await tx.rolePermission.createMany({
      data: wanted.map((permission) => ({ tenantId, roleId: current.id, permission })),
      skipDuplicates: true,
    });
    await writeAudit(tx, {
      tenantId,
      actorType: 'SYSTEM',
      action: 'role.updated',
      entityType: 'Role',
      entityId: current.id,
      before: { name: current.name, description: current.description, permissions: had },
      after: { name: definition.name, description: definition.description, permissions: wanted, source: 'sync' },
    });
    result.updated.push(definition.key);
  }
  return result;
}

/** Gives a user the system Tenant Admin role at tenant scope, unless they already have it. Audited as SYSTEM. */
export function assignTenantAdmin(
  tx: TenantTransaction,
  tenantId: string,
  userId: string,
  tenantAdminRoleId: string,
  source: string,
): Promise<boolean> {
  return assignSystemRole(tx, { tenantId, userId, roleId: tenantAdminRoleId, systemKey: 'TENANT_ADMIN', scope: 'TENANT', source });
}

/** Gives a user the default Employee role at SELF scope, unless they already have it. Audited as SYSTEM. */
export function assignDefaultEmployee(
  tx: TenantTransaction,
  tenantId: string,
  userId: string,
  employeeRoleId: string,
  source: string,
): Promise<boolean> {
  return assignSystemRole(tx, { tenantId, userId, roleId: employeeRoleId, systemKey: 'EMPLOYEE', scope: 'SELF', source });
}

async function assignSystemRole(
  tx: TenantTransaction,
  input: { tenantId: string; userId: string; roleId: string; systemKey: SystemRoleKey; scope: 'TENANT' | 'SELF'; source: string },
): Promise<boolean> {
  const { tenantId, userId, roleId, systemKey, scope, source } = input;
  const existing = await tx.roleAssignment.findFirst({ where: { userId, roleId, scope }, select: { id: true } });
  if (existing) {
    return false;
  }
  const assignment = await tx.roleAssignment.create({
    data: { tenantId, userId, roleId, scope, scopeId: null },
    select: { id: true },
  });
  await writeAudit(tx, {
    tenantId,
    actorType: 'SYSTEM',
    action: 'role_assignment.created',
    entityType: 'RoleAssignment',
    entityId: assignment.id,
    after: { userId, roleId, systemKey, scope, scopeId: null, source },
  });
  return true;
}
