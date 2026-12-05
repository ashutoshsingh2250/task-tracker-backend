import { Injectable } from '@nestjs/common';
import { afterNameCursor, NAME_ORDER, type PageRequest } from '../common/pagination.js';
import { Prisma, type RoleScope } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

const LEGAL_ENTITY_SELECT = { id: true, name: true, createdAt: true, updatedAt: true } satisfies Prisma.LegalEntitySelect;
const SITE_SELECT = {
  id: true,
  name: true,
  legalEntityId: true,
  address: true,
  timezone: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.SiteSelect;
const DEPARTMENT_SELECT = { id: true, name: true, parentId: true, createdAt: true, updatedAt: true } satisfies Prisma.DepartmentSelect;
const TEAM_SELECT = {
  id: true,
  name: true,
  departmentId: true,
  managerId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.TeamSelect;

export type LegalEntityRecord = Prisma.LegalEntityGetPayload<{ select: typeof LEGAL_ENTITY_SELECT }>;
export type SiteRecord = Prisma.SiteGetPayload<{ select: typeof SITE_SELECT }>;
export type DepartmentRecord = Prisma.DepartmentGetPayload<{ select: typeof DEPARTMENT_SELECT }>;
export type TeamRecord = Prisma.TeamGetPayload<{ select: typeof TEAM_SELECT }>;

export type OrgTable = 'legal_entities' | 'sites' | 'departments' | 'teams';

const LIVE = { deletedAt: null };
const ACTIVE_USER: Prisma.UserWhereInput = { status: { in: ['ACTIVE', 'INVITED'] } };

function pageArgs(page: PageRequest) {
  return { orderBy: NAME_ORDER, take: page.limit + 1 };
}

const insensitive = (name: string) => ({ equals: name, mode: 'insensitive' as const });

/** Prisma access for legal entities, sites, departments, and teams. Every method runs inside withTenant. */
@Injectable()
export class OrgRepository {
  /**
   * Serializes org structure writes in a tenant until the transaction ends, so name, cycle, depth, and
   * delete-guard checks cannot interleave.
   */
  async lockOrgStructure(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-structure:${tenantId}`}, 0))`;
  }

  /**
   * Locks a live unit's row before it is deactivated. Writers that attach records to a unit (role
   * assignments, user placement) read it FOR SHARE, so they wait for this and then see the deactivation.
   */
  async lockForUpdate(tx: TenantTransaction, table: OrgTable, id: string): Promise<boolean> {
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id::text AS id FROM ${Prisma.raw(`"${table}"`)} WHERE id = ${id}::uuid AND "deletedAt" IS NULL FOR UPDATE`,
    );
    return rows.length === 1;
  }

  // ---------------------------------------------------------------- legal entities

  listLegalEntities(tx: TenantTransaction, where: Prisma.LegalEntityWhereInput, page: PageRequest): Promise<LegalEntityRecord[]> {
    return tx.legalEntity.findMany({
      where: { AND: [LIVE, where, afterNameCursor(page.after)] },
      select: LEGAL_ENTITY_SELECT,
      ...pageArgs(page),
    });
  }

  findLegalEntity(tx: TenantTransaction, id: string): Promise<LegalEntityRecord | null> {
    return tx.legalEntity.findFirst({ where: { id, ...LIVE }, select: LEGAL_ENTITY_SELECT });
  }

  async legalEntityNameTaken(tx: TenantTransaction, name: string, exceptId?: string): Promise<boolean> {
    const found = await tx.legalEntity.findFirst({
      where: { ...LIVE, name: insensitive(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createLegalEntity(tx: TenantTransaction, data: { tenantId: string; name: string }): Promise<LegalEntityRecord> {
    return tx.legalEntity.create({ data, select: LEGAL_ENTITY_SELECT });
  }

  updateLegalEntity(tx: TenantTransaction, id: string, data: { name?: string }): Promise<LegalEntityRecord> {
    return tx.legalEntity.update({ where: { id }, data, select: LEGAL_ENTITY_SELECT });
  }

  // ---------------------------------------------------------------- sites

  listSites(tx: TenantTransaction, where: Prisma.SiteWhereInput, page: PageRequest): Promise<SiteRecord[]> {
    return tx.site.findMany({ where: { AND: [LIVE, where, afterNameCursor(page.after)] }, select: SITE_SELECT, ...pageArgs(page) });
  }

  findSite(tx: TenantTransaction, id: string): Promise<SiteRecord | null> {
    return tx.site.findFirst({ where: { id, ...LIVE }, select: SITE_SELECT });
  }

  async siteNameTaken(tx: TenantTransaction, legalEntityId: string | null, name: string, exceptId?: string): Promise<boolean> {
    const found = await tx.site.findFirst({
      where: { ...LIVE, legalEntityId, name: insensitive(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createSite(
    tx: TenantTransaction,
    data: { tenantId: string; name: string; timezone: string; address: string | null; legalEntityId: string | null },
  ): Promise<SiteRecord> {
    return tx.site.create({ data, select: SITE_SELECT });
  }

  updateSite(
    tx: TenantTransaction,
    id: string,
    data: { name?: string; timezone?: string; address?: string | null; legalEntityId?: string | null },
  ): Promise<SiteRecord> {
    return tx.site.update({ where: { id }, data, select: SITE_SELECT });
  }

  /**
   * Whether any punch belongs to the site: recorded there (siteId), through its geofence, or made by a user
   * placed at the site (punches made before siteId was recorded).
   */
  async sitePunchExists(tx: TenantTransaction, siteId: string): Promise<boolean> {
    const found = await tx.punch.findFirst({
      where: { OR: [{ siteId }, { geofence: { siteId } }, { user: { siteId } }] },
      select: { id: true },
    });
    return found !== null;
  }

  // ---------------------------------------------------------------- departments

  listDepartments(tx: TenantTransaction, where: Prisma.DepartmentWhereInput, page: PageRequest): Promise<DepartmentRecord[]> {
    return tx.department.findMany({
      where: { AND: [LIVE, where, afterNameCursor(page.after)] },
      select: DEPARTMENT_SELECT,
      ...pageArgs(page),
    });
  }

  findDepartment(tx: TenantTransaction, id: string): Promise<DepartmentRecord | null> {
    return tx.department.findFirst({ where: { id, ...LIVE }, select: DEPARTMENT_SELECT });
  }

  async departmentNameTaken(tx: TenantTransaction, parentId: string | null, name: string, exceptId?: string): Promise<boolean> {
    const found = await tx.department.findFirst({
      where: { ...LIVE, parentId, name: insensitive(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createDepartment(tx: TenantTransaction, data: { tenantId: string; name: string; parentId: string | null }): Promise<DepartmentRecord> {
    return tx.department.create({ data, select: DEPARTMENT_SELECT });
  }

  updateDepartment(tx: TenantTransaction, id: string, data: { name?: string; parentId?: string | null }): Promise<DepartmentRecord> {
    return tx.department.update({ where: { id }, data, select: DEPARTMENT_SELECT });
  }

  /** Levels in a department's live subtree, counting the department itself (1 for a department with no children). */
  async departmentHeight(tx: TenantTransaction, id: string): Promise<number> {
    const [row] = await tx.$queryRaw<{ height: number }[]>`
      WITH RECURSIVE down AS (
        SELECT d.id, 1 AS level, ARRAY[d.id] AS seen FROM departments d WHERE d.id = ${id}::uuid
        UNION ALL
        SELECT c.id, down.level + 1, down.seen || c.id
        FROM departments c JOIN down ON c."parentId" = down.id
        WHERE c."deletedAt" IS NULL AND NOT c.id = ANY(down.seen)
      )
      SELECT max(level)::int AS height FROM down`;
    return row?.height ?? 1;
  }

  // ---------------------------------------------------------------- teams

  listTeams(tx: TenantTransaction, where: Prisma.TeamWhereInput, page: PageRequest): Promise<TeamRecord[]> {
    return tx.team.findMany({ where: { AND: [LIVE, where, afterNameCursor(page.after)] }, select: TEAM_SELECT, ...pageArgs(page) });
  }

  findTeam(tx: TenantTransaction, id: string): Promise<TeamRecord | null> {
    return tx.team.findFirst({ where: { id, ...LIVE }, select: TEAM_SELECT });
  }

  async teamNameTaken(tx: TenantTransaction, departmentId: string | null, name: string, exceptId?: string): Promise<boolean> {
    const found = await tx.team.findFirst({
      where: { ...LIVE, departmentId, name: insensitive(name), ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createTeam(
    tx: TenantTransaction,
    data: { tenantId: string; name: string; departmentId: string | null; managerId: string | null },
  ): Promise<TeamRecord> {
    return tx.team.create({ data, select: TEAM_SELECT });
  }

  updateTeam(
    tx: TenantTransaction,
    id: string,
    data: { name?: string; departmentId?: string | null; managerId?: string | null },
  ): Promise<TeamRecord> {
    return tx.team.update({ where: { id }, data, select: TEAM_SELECT });
  }

  /** An active user, share-locked so a concurrent deactivation waits for this transaction. */
  async findActiveUser(tx: TenantTransaction, userId: string): Promise<{ id: string } | null> {
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM users WHERE id = ${userId}::uuid AND status = 'ACTIVE' FOR SHARE`;
    return row ?? null;
  }

  // ---------------------------------------------------------------- deactivation

  async deactivate(tx: TenantTransaction, table: OrgTable, id: string, at: Date): Promise<void> {
    const data = { deletedAt: at };
    switch (table) {
      case 'legal_entities':
        await tx.legalEntity.update({ where: { id }, data });
        return;
      case 'sites':
        await tx.site.update({ where: { id }, data });
        return;
      case 'departments':
        await tx.department.update({ where: { id }, data });
        return;
      case 'teams':
        await tx.team.update({ where: { id }, data });
        return;
    }
  }

  countRoleAssignments(tx: TenantTransaction, scope: RoleScope, scopeId: string): Promise<number> {
    return tx.roleAssignment.count({ where: { scope, scopeId } });
  }

  countSitesOf(tx: TenantTransaction, legalEntityId: string): Promise<number> {
    return tx.site.count({ where: { ...LIVE, legalEntityId } });
  }

  countActiveUsers(tx: TenantTransaction, where: Prisma.UserWhereInput): Promise<number> {
    return tx.user.count({ where: { AND: [ACTIVE_USER, where] } });
  }

  countActiveGeofences(tx: TenantTransaction, siteId: string): Promise<number> {
    return tx.geofence.count({ where: { siteId, active: true } });
  }

  /** Holidays of this site on or after a date (YYYY-MM-DD). */
  countHolidaysFrom(tx: TenantTransaction, siteId: string, fromDate: string): Promise<number> {
    return tx.holiday.count({ where: { siteId, date: { gte: new Date(`${fromDate}T00:00:00Z`) } } });
  }

  countSubdepartments(tx: TenantTransaction, parentId: string): Promise<number> {
    return tx.department.count({ where: { ...LIVE, parentId } });
  }

  countTeamsOf(tx: TenantTransaction, departmentId: string): Promise<number> {
    return tx.team.count({ where: { ...LIVE, departmentId } });
  }

  // ---------------------------------------------------------------- tree

  async treeUnits(
    tx: TenantTransaction,
    where: {
      legalEntities: Prisma.LegalEntityWhereInput;
      sites: Prisma.SiteWhereInput;
      departments: Prisma.DepartmentWhereInput;
      teams: Prisma.TeamWhereInput;
    },
  ) {
    const [legalEntities, sites, departments, teams] = [
      await tx.legalEntity.findMany({ where: { AND: [LIVE, where.legalEntities] }, select: { id: true, name: true }, orderBy: NAME_ORDER }),
      await tx.site.findMany({
        where: { AND: [LIVE, where.sites] },
        select: { id: true, name: true, timezone: true, legalEntityId: true },
        orderBy: NAME_ORDER,
      }),
      await tx.department.findMany({
        where: { AND: [LIVE, where.departments] },
        select: { id: true, name: true, parentId: true },
        orderBy: NAME_ORDER,
      }),
      await tx.team.findMany({
        where: { AND: [LIVE, where.teams] },
        select: { id: true, name: true, departmentId: true, managerId: true },
        orderBy: NAME_ORDER,
      }),
    ];
    return { legalEntities, sites, departments, teams };
  }
}
