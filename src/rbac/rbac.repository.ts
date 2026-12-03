import { Injectable } from '@nestjs/common';
import type { Prisma, RoleScope } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { UserPlacement } from './access.js';

const ROLE_SELECT = {
  id: true,
  name: true,
  description: true,
  isSystem: true,
  systemKey: true,
  permissions: { select: { permission: true }, orderBy: { permission: 'asc' } },
} satisfies Prisma.RoleSelect;

export type RoleRecord = Prisma.RoleGetPayload<{ select: typeof ROLE_SELECT }>;

const ASSIGNMENT_SELECT = {
  id: true,
  userId: true,
  scope: true,
  scopeId: true,
  createdAt: true,
  role: { select: ROLE_SELECT },
} satisfies Prisma.RoleAssignmentSelect;

export type AssignmentRecord = Prisma.RoleAssignmentGetPayload<{ select: typeof ASSIGNMENT_SELECT }>;

/** Prisma access for roles, permissions, assignments, and scope lookups. Every method runs inside withTenant. */
@Injectable()
export class RbacRepository {
  assignmentsForUser(tx: TenantTransaction, userId: string): Promise<AssignmentRecord[]> {
    return tx.roleAssignment.findMany({
      where: { userId },
      select: ASSIGNMENT_SELECT,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    });
  }

  findAssignment(tx: TenantTransaction, assignmentId: string): Promise<AssignmentRecord | null> {
    return tx.roleAssignment.findUnique({ where: { id: assignmentId }, select: ASSIGNMENT_SELECT });
  }

  findDuplicateAssignment(
    tx: TenantTransaction,
    data: { userId: string; roleId: string; scope: RoleScope; scopeId: string | null },
  ) {
    return tx.roleAssignment.findFirst({ where: data, select: { id: true } });
  }

  createAssignment(
    tx: TenantTransaction,
    data: { tenantId: string; userId: string; roleId: string; scope: RoleScope; scopeId: string | null },
  ): Promise<AssignmentRecord> {
    return tx.roleAssignment.create({ data, select: ASSIGNMENT_SELECT });
  }

  async deleteAssignment(tx: TenantTransaction, assignmentId: string): Promise<void> {
    await tx.roleAssignment.delete({ where: { id: assignmentId } });
  }

  async userPlacement(tx: TenantTransaction, userId: string): Promise<(UserPlacement & { status: string }) | null> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { id: true, status: true, siteId: true, departmentId: true, teamId: true, site: { select: { legalEntityId: true } } },
    });
    if (!user) {
      return null;
    }
    return {
      id: user.id,
      status: user.status,
      siteId: user.siteId,
      legalEntityId: user.site?.legalEntityId ?? null,
      departmentId: user.departmentId,
      teamId: user.teamId,
    };
  }

  findUserSummary(tx: TenantTransaction, userId: string) {
    return tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, status: true } });
  }

  /** Direct and indirect reports of a manager. UNION (not UNION ALL) stops at a cycle in the reporting line. */
  async reportIds(tx: TenantTransaction, managerId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE reports AS (
        SELECT u.id FROM users u WHERE u."managerId" = ${managerId}::uuid
        UNION
        SELECT u.id FROM users u JOIN reports r ON u."managerId" = r.id
      )
      SELECT id::text AS id FROM reports WHERE id <> ${managerId}::uuid`;
    return rows.map((row) => row.id);
  }

  findSite(tx: TenantTransaction, siteId: string) {
    return tx.site.findUnique({ where: { id: siteId }, select: { id: true, legalEntityId: true } });
  }

  findTeam(tx: TenantTransaction, teamId: string) {
    return tx.team.findUnique({ where: { id: teamId }, select: { id: true, departmentId: true } });
  }

  findLegalEntity(tx: TenantTransaction, legalEntityId: string) {
    return tx.legalEntity.findUnique({ where: { id: legalEntityId }, select: { id: true } });
  }

  findDepartment(tx: TenantTransaction, departmentId: string) {
    return tx.department.findUnique({ where: { id: departmentId }, select: { id: true } });
  }

  listRoles(tx: TenantTransaction): Promise<RoleRecord[]> {
    return tx.role.findMany({ select: ROLE_SELECT, orderBy: [{ isSystem: 'desc' }, { name: 'asc' }] });
  }

  findRole(tx: TenantTransaction, roleId: string): Promise<RoleRecord | null> {
    return tx.role.findUnique({ where: { id: roleId }, select: ROLE_SELECT });
  }

  findRoleByName(tx: TenantTransaction, name: string) {
    return tx.role.findFirst({ where: { name: { equals: name, mode: 'insensitive' } }, select: { id: true } });
  }

  createRole(
    tx: TenantTransaction,
    data: { tenantId: string; name: string; description: string | null; permissions: readonly string[] },
  ): Promise<RoleRecord> {
    return tx.role.create({
      data: {
        tenantId: data.tenantId,
        name: data.name,
        description: data.description,
        permissions: { create: data.permissions.map((permission) => ({ tenantId: data.tenantId, permission })) },
      },
      select: ROLE_SELECT,
    });
  }

  updateRole(tx: TenantTransaction, roleId: string, data: { name?: string; description?: string | null }) {
    return tx.role.update({ where: { id: roleId }, data, select: { id: true } });
  }

  async setRolePermissions(tx: TenantTransaction, tenantId: string, roleId: string, permissions: readonly string[]) {
    await tx.rolePermission.deleteMany({ where: { roleId, permission: { notIn: [...permissions] } } });
    await tx.rolePermission.createMany({
      data: permissions.map((permission) => ({ tenantId, roleId, permission })),
      skipDuplicates: true,
    });
  }

  /** Serializes changes that could remove the last Tenant Admin. Held until the transaction ends. */
  async lockTenant(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId}::uuid FOR UPDATE`;
  }

  /** Tenant-scope assignments of the system Tenant Admin role held by active users, other than one assignment. */
  countActiveTenantAdmins(tx: TenantTransaction, exceptAssignmentId: string): Promise<number> {
    return tx.roleAssignment.count({
      where: {
        id: { not: exceptAssignmentId },
        scope: 'TENANT',
        role: { systemKey: 'TENANT_ADMIN' },
        user: { status: 'ACTIVE' },
      },
    });
  }
}
