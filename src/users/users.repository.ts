import { Injectable } from '@nestjs/common';
import type { Prisma, UserStatus } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

const UNIT = { select: { id: true, name: true, deletedAt: true } } as const;

export const USER_SELECT = {
  id: true,
  email: true,
  phone: true,
  name: true,
  employeeCode: true,
  status: true,
  locale: true,
  timezone: true,
  siteId: true,
  departmentId: true,
  teamId: true,
  managerId: true,
  passwordHash: true,
  lockedAt: true,
  mfaEnabledAt: true,
  consentVersion: true,
  consentAt: true,
  invitationExpiresAt: true,
  createdAt: true,
  updatedAt: true,
  site: UNIT,
  department: UNIT,
  team: UNIT,
  manager: { select: { id: true, name: true } },
} satisfies Prisma.UserSelect;

export type UserRecord = Prisma.UserGetPayload<{ select: typeof USER_SELECT }>;

export interface UserRow {
  id: string;
  tenantId: string;
  email: string;
  name: string;
  employeeCode: string | null;
  phone: string | null;
  locale: string;
  timezone: string | null;
  siteId: string | null;
  departmentId: string | null;
  teamId: string | null;
  managerId: string | null;
  status: UserStatus;
  invitationExpiresAt: Date | null;
}

export interface PersonRef {
  id: string;
  name: string;
  email: string;
  employeeCode: string | null;
  status: UserStatus;
}

/** Prisma access for user administration and self-service. Every method runs inside withTenant. */
@Injectable()
export class UsersRepository {
  liveShifts(tx: TenantTransaction) {
    return tx.shift.findMany({ where: { deletedAt: null }, select: { id: true, name: true } });
  }

  findUser(tx: TenantTransaction, userId: string): Promise<UserRecord | null> {
    return tx.user.findUnique({ where: { id: userId }, select: USER_SELECT });
  }

  listUsers(tx: TenantTransaction, where: Prisma.UserWhereInput, take: number): Promise<UserRecord[]> {
    return tx.user.findMany({ where, select: USER_SELECT, orderBy: [{ name: 'asc' }, { id: 'asc' }], take });
  }

  /** Locks the user's row for the rest of the transaction, so concurrent status changes run one at a time. */
  async lockUser(tx: TenantTransaction, userId: string): Promise<{ id: string; status: UserStatus; hasPassword: boolean } | null> {
    const [row] = await tx.$queryRaw<{ id: string; status: UserStatus; hasPassword: boolean }[]>`
      SELECT id::text AS id, status, "passwordHash" IS NOT NULL AS "hasPassword" FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    return row ?? null;
  }

  /** Share-locks people who become managers, so they cannot be deactivated until this transaction ends. */
  async lockPeople(tx: TenantTransaction, userIds: readonly string[]): Promise<Map<string, UserStatus>> {
    if (userIds.length === 0) {
      return new Map();
    }
    const rows = await tx.$queryRaw<{ id: string; status: UserStatus }[]>`
      SELECT id::text AS id, status FROM users WHERE id = ANY(${[...userIds]}::uuid[]) FOR SHARE`;
    return new Map(rows.map((row) => [row.id, row.status]));
  }

  /**
   * Serializes changes to reporting lines in the tenant (a new manager, reassigned reports, a deactivation),
   * so two concurrent changes cannot form a cycle between them. Held until the transaction ends.
   */
  async lockReportingLines(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`reporting-lines:${tenantId}`}, 0))`;
  }

  /** Everyone below the user in the reporting line. UNION stops at a cycle. */
  async reportsBelow(tx: TenantTransaction, userId: string): Promise<Set<string>> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      WITH RECURSIVE below AS (
        SELECT u.id FROM users u WHERE u."managerId" = ${userId}::uuid
        UNION
        SELECT u.id FROM users u JOIN below b ON u."managerId" = b.id
      )
      SELECT id::text AS id FROM below WHERE id <> ${userId}::uuid`;
    return new Set(rows.map((row) => row.id));
  }

  /** Direct reports who are active or invited. Deactivated reports keep their old manager. */
  async liveDirectReports(tx: TenantTransaction, managerId: string): Promise<string[]> {
    const rows = await tx.user.findMany({
      where: { managerId, status: { in: ['ACTIVE', 'INVITED'] } },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => row.id);
  }

  async setManager(tx: TenantTransaction, userIds: readonly string[], managerId: string): Promise<void> {
    await tx.user.updateMany({ where: { id: { in: [...userIds] } }, data: { managerId } });
  }

  /**
   * Live teams the user manages, locked so a concurrent team edit or deactivation waits. Team edits read the
   * new manager FOR SHARE, so one that names this user waits for the user's row and then sees the new status.
   */
  lockManagedTeams(tx: TenantTransaction, managerId: string): Promise<{ id: string; name: string; departmentId: string | null }[]> {
    return tx.$queryRaw<{ id: string; name: string; departmentId: string | null }[]>`
      SELECT id::text AS id, name, "departmentId"::text AS "departmentId" FROM teams
      WHERE "managerId" = ${managerId}::uuid AND "deletedAt" IS NULL ORDER BY name, id FOR UPDATE`;
  }

  async setTeamManager(tx: TenantTransaction, teamIds: readonly string[], managerId: string): Promise<void> {
    await tx.team.updateMany({ where: { id: { in: [...teamIds] } }, data: { managerId } });
  }

  /** Which of these emails, employee codes, and phones someone in the tenant already has. */
  async takenIdentifiers(
    tx: TenantTransaction,
    values: { emails: string[]; employeeCodes: string[]; phones: string[] },
    exceptUserId?: string,
  ): Promise<{ emails: Set<string>; employeeCodes: Set<string>; phones: Set<string> }> {
    const clauses: Prisma.UserWhereInput[] = [];
    if (values.emails.length > 0) clauses.push({ email: { in: values.emails } });
    if (values.employeeCodes.length > 0) clauses.push({ employeeCode: { in: values.employeeCodes } });
    if (values.phones.length > 0) clauses.push({ phone: { in: values.phones } });
    const rows =
      clauses.length === 0
        ? []
        : await tx.user.findMany({
            where: { OR: clauses, ...(exceptUserId ? { id: { not: exceptUserId } } : {}) },
            select: { email: true, employeeCode: true, phone: true },
          });
    return {
      emails: new Set(rows.map((r) => r.email).filter((v) => values.emails.includes(v))),
      employeeCodes: new Set(rows.map((r) => r.employeeCode).filter((v): v is string => v !== null && values.employeeCodes.includes(v))),
      phones: new Set(rows.map((r) => r.phone).filter((v): v is string => v !== null && values.phones.includes(v))),
    };
  }

  async createUsers(tx: TenantTransaction, rows: readonly UserRow[]): Promise<void> {
    await tx.user.createMany({ data: rows.map((row) => ({ ...row })) });
  }

  updateUser(tx: TenantTransaction, userId: string, data: Prisma.UserUncheckedUpdateInput): Promise<UserRecord> {
    return tx.user.update({ where: { id: userId }, data, select: USER_SELECT });
  }

  /** Active and invited users, by name, for pickers. Only ids and names leave this method. */
  directory(tx: TenantTransaction, where: Prisma.UserWhereInput, take: number) {
    return tx.user.findMany({
      where: { AND: [{ status: 'ACTIVE' }, where] },
      select: { id: true, name: true },
      orderBy: [{ name: 'asc' }, { id: 'asc' }],
      take,
    });
  }

  /** The caller's own placement for the Today screen: live site with active geofences, live team, manager. */
  selfContext(tx: TenantTransaction, userId: string) {
    return tx.user.findUnique({
      where: { id: userId },
      select: {
        site: {
          select: {
            id: true,
            name: true,
            address: true,
            timezone: true,
            deletedAt: true,
            geofences: {
              where: { active: true },
              select: { id: true, name: true, centerLat: true, centerLng: true, radiusM: true },
              orderBy: [{ name: 'asc' }, { id: 'asc' }],
            },
          },
        },
        team: UNIT,
        manager: { select: { name: true } },
      },
    });
  }

  /** For the invitation email: the invitee and the tenant's name and slug. */
  async findInvitee(tx: TenantTransaction, userId: string) {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: { email: true, locale: true, status: true, invitationExpiresAt: true, tenant: { select: { name: true, slug: true } } },
    });
    return user;
  }

  // CSV import: name lookups over every live unit, and people by email, employee code, or name.

  liveSites(tx: TenantTransaction) {
    return tx.site.findMany({ where: { deletedAt: null }, select: { id: true, name: true } });
  }

  liveDepartments(tx: TenantTransaction) {
    return tx.department.findMany({ where: { deletedAt: null }, select: { id: true, name: true } });
  }

  liveTeams(tx: TenantTransaction) {
    return tx.team.findMany({ where: { deletedAt: null }, select: { id: true, name: true } });
  }

  findPeople(tx: TenantTransaction, refs: { emails: string[]; codes: string[]; names: string[] }): Promise<PersonRef[]> {
    return tx.$queryRaw<PersonRef[]>`
      SELECT id::text AS id, name, email, "employeeCode", status FROM users
      WHERE email = ANY(${refs.emails}::text[])
         OR lower("employeeCode") = ANY(${refs.codes}::text[])
         OR lower(name) = ANY(${refs.names}::text[])`;
  }

  createImport(tx: TenantTransaction, data: Prisma.UserImportUncheckedCreateInput) {
    return tx.userImport.create({ data, select: { id: true, expiresAt: true } });
  }

  /** Locks the plan, so two applies of one plan run one at a time and the second sees it used. */
  async lockImport(tx: TenantTransaction, importId: string, createdById: string) {
    const [row] = await tx.$queryRaw<{ id: string; fileSha256: string | null; status: string; expiresAt: Date; rowCount: number }[]>`
      SELECT id::text AS id, "fileSha256", status::text AS status, "expiresAt", "rowCount" FROM user_imports
      WHERE id = ${importId}::uuid AND "createdById" = ${createdById}::uuid FOR UPDATE`;
    return row ?? null;
  }

  /** VALIDATED to APPLIED, once: false if the plan was not VALIDATED. Clears the file hash. */
  async markImportApplied(tx: TenantTransaction, importId: string, appliedAt: Date, createdCount: number): Promise<boolean> {
    const { count } = await tx.userImport.updateMany({
      where: { id: importId, status: 'VALIDATED' },
      data: { status: 'APPLIED', appliedAt, createdCount, fileSha256: null },
    });
    return count === 1;
  }

  /** Clears the file hash of the tenant's expired, unapplied plans. Returns how many were cleared. */
  async clearExpiredImportHashes(tx: TenantTransaction, now: Date): Promise<number> {
    const { count } = await tx.userImport.updateMany({
      where: { status: 'VALIDATED', expiresAt: { lte: now }, fileSha256: { not: null } },
      data: { fileSha256: null },
    });
    return count;
  }
}
