import { Injectable } from '@nestjs/common';
import type { Prisma, RoleScope } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { UserPlacement } from './access.js';
import type { Permission } from './permissions.js';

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

  assignmentsForPermission(tx: TenantTransaction, permission: Permission): Promise<AssignmentRecord[]> {
    return tx.roleAssignment.findMany({
      where: { role: { permissions: { some: { permission } } } },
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
      departmentPath: user.departmentId ? await this.departmentPath(tx, user.departmentId) : [],
      teamId: user.teamId,
    };
  }

  /** A department followed by its ancestors, nearest first. Stops at a cycle. */
  async departmentPath(tx: TenantTransaction, departmentId: string): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE up AS (
        SELECT d.id, d."parentId", 0 AS depth, ARRAY[d.id] AS seen FROM departments d WHERE d.id = ${departmentId}::uuid
        UNION ALL
        SELECT p.id, p."parentId", up.depth + 1, up.seen || p.id
        FROM departments p JOIN up ON p.id = up."parentId"
        WHERE NOT p.id = ANY(up.seen)
      )
      SELECT id::text AS id FROM up ORDER BY depth`;
    return rows.map((row) => row.id);
  }

  /** The departments and all their subdepartments. UNION stops at a cycle. */
  async departmentSubtree(tx: TenantTransaction, rootIds: readonly string[]): Promise<string[]> {
    if (rootIds.length === 0) {
      return [];
    }
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE down AS (
        SELECT d.id FROM departments d WHERE d.id = ANY(${[...rootIds]}::uuid[])
        UNION
        SELECT c.id FROM departments c JOIN down ON c."parentId" = down.id
      )
      SELECT id::text AS id FROM down`;
    return rows.map((row) => row.id);
  }

  async userIdsMatching(tx: TenantTransaction, userIds: readonly string[], where: Prisma.UserWhereInput): Promise<string[]> {
    const rows = await tx.user.findMany({ where: { AND: [{ id: { in: [...userIds] } }, where] }, select: { id: true } });
    return rows.map((row) => row.id);
  }

  async userIdsWhere(tx: TenantTransaction, where: Prisma.UserWhereInput): Promise<string[]> {
    const rows = await tx.user.findMany({ where, select: { id: true } });
    return rows.map((row) => row.id);
  }

  findUserSummary(tx: TenantTransaction, userId: string) {
    return tx.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, status: true, mfaEnabledAt: true, tenant: { select: { name: true } } } });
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

  // The four lookups below find live (not deactivated) units and hold a share lock on the row until the
  // transaction ends, so a concurrent deactivation waits and then sees what was added (org delete guards).

  async findSite(tx: TenantTransaction, siteId: string): Promise<{ id: string; legalEntityId: string | null } | null> {
    const [row] = await tx.$queryRaw<{ id: string; legalEntityId: string | null }[]>`
      SELECT id::text AS id, "legalEntityId"::text AS "legalEntityId" FROM sites
      WHERE id = ${siteId}::uuid AND "deletedAt" IS NULL FOR SHARE`;
    return row ?? null;
  }

  async findTeam(tx: TenantTransaction, teamId: string): Promise<{ id: string; departmentId: string | null } | null> {
    const [row] = await tx.$queryRaw<{ id: string; departmentId: string | null }[]>`
      SELECT id::text AS id, "departmentId"::text AS "departmentId" FROM teams
      WHERE id = ${teamId}::uuid AND "deletedAt" IS NULL FOR SHARE`;
    return row ?? null;
  }

  async findLegalEntity(tx: TenantTransaction, legalEntityId: string): Promise<{ id: string } | null> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM legal_entities WHERE id = ${legalEntityId}::uuid AND "deletedAt" IS NULL FOR SHARE`;
    return row ?? null;
  }

  async findDepartment(tx: TenantTransaction, departmentId: string): Promise<{ id: string } | null> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM departments WHERE id = ${departmentId}::uuid AND "deletedAt" IS NULL FOR SHARE`;
    return row ?? null;
  }

  /** Where the given users are placed, for what SELF and REPORTS grants let a user read. */
  async placementsOf(tx: TenantTransaction, userIds: readonly string[]): Promise<UserPlacement[]> {
    const rows = await tx.user.findMany({
      where: { id: { in: [...userIds] } },
      select: { id: true, siteId: true, departmentId: true, teamId: true, site: { select: { legalEntityId: true } } },
    });
    return Promise.all(rows.map(async (row) => ({
      id: row.id,
      siteId: row.siteId,
      legalEntityId: row.site?.legalEntityId ?? null,
      departmentId: row.departmentId,
      departmentPath: row.departmentId ? await this.departmentPath(tx, row.departmentId) : [],
      teamId: row.teamId,
    })));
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

  /**
   * Serializes changes that could remove the last Tenant Admin. Held until the transaction ends. NO KEY UPDATE
   * conflicts with itself but not with the KEY SHARE lock every foreign-key insert takes on the tenant row, so
   * other writes in the tenant (audit rows included) do not queue behind it or deadlock with it.
   */
  async lockTenant(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${tenantId}::uuid FOR NO KEY UPDATE`;
  }

  findSystemRoleId(tx: TenantTransaction, systemKey: string) {
    return tx.role.findFirst({ where: { systemKey }, select: { id: true } });
  }

  async createAssignments(
    tx: TenantTransaction,
    rows: { id: string; tenantId: string; userId: string; roleId: string; scope: RoleScope; scopeId: string | null }[],
  ): Promise<void> {
    await tx.roleAssignment.createMany({ data: rows });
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
