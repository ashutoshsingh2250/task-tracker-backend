import { writeAudit } from '../audit/audit.repository.js';
import type { PrismaClient } from '../generated/prisma/client.js';
import { runInTenant, type TenantTransaction } from '../prisma/prisma.service.js';
import { seedTaskStatuses } from '../tasks/seed-task-statuses.js';
import { assignTenantAdmin, seedSystemRoles } from './seed-system-roles.js';
import type { SystemRoleKey } from './system-roles.js';

export interface TenantRoleSync {
  tenantId: string;
  slug: string;
  created: SystemRoleKey[];
  updated: SystemRoleKey[];
  /** Users with the Tenant Admin role at tenant scope, in any status. */
  tenantAdmins: number;
  adminAssigned: boolean;
  /** Active or invited users who were given the Employee role at SELF scope. */
  employeeRolesAdded: number;
  /** Default task statuses created, for a tenant that had none. */
  taskStatusesSeeded: number;
}

export interface SyncOptions {
  /** Only this tenant. */
  tenantSlug?: string;
  /** With tenantSlug: make this existing user a Tenant Admin. */
  adminEmail?: string;
}

export class SyncTargetNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SyncTargetNotFoundError';
  }
}

/**
 * Lists tenants through the tenant_directory policy (owner role only, transaction-local flag), since FORCE
 * RLS hides every tenant row without a tenant context.
 */
export async function listTenants(owner: PrismaClient, slug?: string) {
  return owner.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`;
    return tx.tenant.findMany({ where: slug ? { slug } : {}, select: { id: true, slug: true }, orderBy: { slug: 'asc' } });
  });
}

/**
 * Backfill: seeds or updates the system roles in every tenant (or one), gives users the default Employee
 * role, and seeds the default task statuses where a tenant has none, one transaction per tenant. Idempotent. Needs a client on the owner role.
 */
export async function syncSystemRoles(owner: PrismaClient, options: SyncOptions = {}): Promise<TenantRoleSync[]> {
  const tenants = await listTenants(owner, options.tenantSlug);
  if (options.tenantSlug && tenants.length === 0) {
    throw new SyncTargetNotFoundError(`No tenant with the slug ${options.tenantSlug}`);
  }
  const reports: TenantRoleSync[] = [];
  for (const tenant of tenants) {
    reports.push(
      await runInTenant(owner, tenant.id, async (tx) => {
        const seeded = await seedSystemRoles(tx, tenant.id);
        let adminAssigned = false;
        if (options.adminEmail) {
          const user = await tx.user.findFirst({ where: { email: options.adminEmail.trim().toLowerCase() }, select: { id: true } });
          if (!user) {
            throw new SyncTargetNotFoundError(`No user with that email in tenant ${tenant.slug}`);
          }
          adminAssigned = await assignTenantAdmin(tx, tenant.id, user.id, seeded.roleIds.TENANT_ADMIN, 'roles:sync');
        }
        const employeeRolesAdded = await assignDefaultEmployeeRoles(tx, tenant.id, seeded.roleIds.EMPLOYEE);
        const taskStatusesSeeded = await seedTaskStatuses(tx, tenant.id, 'roles:sync');
        const tenantAdmins = await tx.roleAssignment.count({
          where: { roleId: seeded.roleIds.TENANT_ADMIN, scope: 'TENANT' },
        });
        return {
          tenantId: tenant.id,
          slug: tenant.slug,
          created: seeded.created,
          updated: seeded.updated,
          tenantAdmins,
          adminAssigned,
          employeeRolesAdded,
          taskStatusesSeeded,
        };
      }),
    );
  }
  return reports;
}

/**
 * Gives every active or invited user without it the Employee role at SELF scope, the default every user gets
 * (docs/DECISIONS.md). Audited per assignment. Deactivated users are left alone.
 */
async function assignDefaultEmployeeRoles(tx: TenantTransaction, tenantId: string, employeeRoleId: string): Promise<number> {
  const users = await tx.user.findMany({
    where: {
      status: { in: ['ACTIVE', 'INVITED'] },
      roleAssignments: { none: { roleId: employeeRoleId, scope: 'SELF' } },
    },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  for (const user of users) {
    const assignment = await tx.roleAssignment.create({
      data: { tenantId, userId: user.id, roleId: employeeRoleId, scope: 'SELF', scopeId: null },
      select: { id: true },
    });
    await writeAudit(tx, {
      tenantId,
      actorType: 'SYSTEM',
      action: 'role_assignment.created',
      entityType: 'RoleAssignment',
      entityId: assignment.id,
      after: { userId: user.id, roleId: employeeRoleId, systemKey: 'EMPLOYEE', scope: 'SELF', scopeId: null, source: 'roles:sync' },
    });
  }
  return users.length;
}
