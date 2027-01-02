import { Injectable } from '@nestjs/common';
import { afterNameCursor, NAME_ORDER, type NameCursor, type PageRequest } from '../common/pagination.js';
import { type OutsideFencePolicy, Prisma, type Weekday } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

const GEOFENCE_SELECT = {
  id: true,
  siteId: true,
  name: true,
  centerLat: true,
  centerLng: true,
  radiusM: true,
  active: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.GeofenceSelect;

const SHIFT_SELECT = {
  id: true,
  name: true,
  flexWindowMinutes: true,
  halfDayPercent: true,
  startMinute: true,
  endMinute: true,
  breakMinutes: true,
  graceMinutes: true,
  overtimeThresholdMinutes: true,
  weeklyOff: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ShiftSelect;

const ASSIGNMENT_SELECT = {
  id: true,
  userId: true,
  shiftId: true,
  startDate: true,
  endDate: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ShiftAssignmentSelect;

const HOLIDAY_SELECT = { id: true, siteId: true, name: true, date: true, createdAt: true, updatedAt: true } satisfies Prisma.HolidaySelect;

export type GeofenceRecord = Prisma.GeofenceGetPayload<{ select: typeof GEOFENCE_SELECT }>;
export type ShiftRecord = Prisma.ShiftGetPayload<{ select: typeof SHIFT_SELECT }>;
export type AssignmentRecord = Prisma.ShiftAssignmentGetPayload<{ select: typeof ASSIGNMENT_SELECT }>;
export type HolidayRecord = Prisma.HolidayGetPayload<{ select: typeof HOLIDAY_SELECT }>;

export interface SiteRow {
  id: string;
  legalEntityId: string | null;
  timezone: string;
  outsideFencePolicy: OutsideFencePolicy | null;
  attendancePolicy: Prisma.JsonValue;
}

export interface LockedUser {
  id: string;
  status: string;
  /** The user's site timezone, or the tenant's when the user has no live site. */
  timezone: string;
}

export interface OverlapRow {
  id: string;
  userId: string;
  shiftId: string;
  startDate: Date;
  endDate: Date | null;
}

const LIVE = { deletedAt: null };

/** (key, id) keyset filters for lists ordered by a date column, then id. */
function afterDateCursor<F extends string>(field: F, after: NameCursor | null) {
  if (!after) {
    return {};
  }
  const date = new Date(`${after.name}T00:00:00.000Z`);
  return { OR: [{ [field]: { gt: date } }, { [field]: date, id: { gt: after.id } }] };
}

@Injectable()
export class AttendanceRepository {
  /**
   * Serializes attendance configuration writes in a tenant (geofences, policies, shifts, holidays), so the
   * geofence limit, the last-geofence rule, and case-insensitive name checks cannot race.
   */
  async lockConfig(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance-config:${tenantId}`}, 0))`;
  }

  /**
   * A live site, read FOR SHARE so a concurrent deactivation waits and then counts what was added, or
   * FOR NO KEY UPDATE when the site row itself is about to change.
   */
  async findSite(tx: TenantTransaction, siteId: string, lock: 'share' | 'update' = 'share'): Promise<SiteRow | null> {
    const mode = Prisma.raw(lock === 'share' ? 'FOR SHARE' : 'FOR NO KEY UPDATE');
    const [row] = await tx.$queryRaw<SiteRow[]>(Prisma.sql`
      SELECT id::text AS id, "legalEntityId"::text AS "legalEntityId", timezone,
             "outsideFencePolicy"::text AS "outsideFencePolicy", "attendancePolicy"
      FROM sites WHERE id = ${siteId}::uuid AND "deletedAt" IS NULL ${mode}`);
    return row ?? null;
  }

  async tenantSettings(tx: TenantTransaction, tenantId: string): Promise<{ settings: Prisma.JsonValue; timezone: string }> {
    return tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true, timezone: true } });
  }

  /** NO KEY UPDATE, as in RbacRepository.lockTenant, so inserts that reference the tenant do not wait. */
  async lockTenantSettings(tx: TenantTransaction, tenantId: string): Promise<Prisma.JsonValue> {
    const [row] = await tx.$queryRaw<{ settings: Prisma.JsonValue }[]>`
      SELECT settings FROM tenants WHERE id = ${tenantId}::uuid FOR NO KEY UPDATE`;
    return row.settings;
  }

  async updateTenantSettings(tx: TenantTransaction, tenantId: string, settings: Prisma.InputJsonObject): Promise<void> {
    await tx.tenant.update({ where: { id: tenantId }, data: { settings } });
  }

  async updateSitePolicy(
    tx: TenantTransaction,
    siteId: string,
    data: { outsideFencePolicy: OutsideFencePolicy | null; attendancePolicy: Prisma.InputJsonObject | null },
  ): Promise<void> {
    await tx.site.update({
      where: { id: siteId },
      data: { outsideFencePolicy: data.outsideFencePolicy, attendancePolicy: data.attendancePolicy ?? Prisma.DbNull },
    });
  }

  // ---------------------------------------------------------------- geofences

  listGeofences(tx: TenantTransaction, siteId: string, active: boolean | undefined, page: PageRequest): Promise<GeofenceRecord[]> {
    return tx.geofence.findMany({
      where: { AND: [{ siteId }, active === undefined ? {} : { active }, afterNameCursor(page.after)] },
      select: GEOFENCE_SELECT,
      orderBy: NAME_ORDER,
      take: page.limit + 1,
    });
  }

  findGeofence(tx: TenantTransaction, siteId: string, geofenceId: string): Promise<GeofenceRecord | null> {
    return tx.geofence.findFirst({ where: { id: geofenceId, siteId }, select: GEOFENCE_SELECT });
  }

  countActiveGeofences(tx: TenantTransaction, siteId: string): Promise<number> {
    return tx.geofence.count({ where: { siteId, active: true } });
  }

  createGeofence(
    tx: TenantTransaction,
    data: { tenantId: string; siteId: string; name: string; centerLat: number; centerLng: number; radiusM: number },
  ): Promise<GeofenceRecord> {
    return tx.geofence.create({ data, select: GEOFENCE_SELECT });
  }

  updateGeofence(
    tx: TenantTransaction,
    geofenceId: string,
    data: { name?: string; centerLat?: number; centerLng?: number; radiusM?: number; active?: boolean },
  ): Promise<GeofenceRecord> {
    return tx.geofence.update({ where: { id: geofenceId }, data, select: GEOFENCE_SELECT });
  }

  // ---------------------------------------------------------------- shifts

  listShifts(tx: TenantTransaction, page: PageRequest): Promise<ShiftRecord[]> {
    return tx.shift.findMany({
      where: { AND: [LIVE, afterNameCursor(page.after)] },
      select: SHIFT_SELECT,
      orderBy: NAME_ORDER,
      take: page.limit + 1,
    });
  }

  findShift(tx: TenantTransaction, shiftId: string): Promise<ShiftRecord | null> {
    return tx.shift.findFirst({ where: { id: shiftId, ...LIVE }, select: SHIFT_SELECT });
  }

  /**
   * A live shift, locked: FOR SHARE when assigning it, so a concurrent deactivation waits and then counts the
   * new assignment; FOR UPDATE before deactivating it.
   */
  async lockShift(tx: TenantTransaction, shiftId: string, lock: 'share' | 'update'): Promise<boolean> {
    const mode = Prisma.raw(lock === 'share' ? 'FOR SHARE' : 'FOR UPDATE');
    const rows = await tx.$queryRaw<{ id: string }[]>(
      Prisma.sql`SELECT id::text AS id FROM shifts WHERE id = ${shiftId}::uuid AND "deletedAt" IS NULL ${mode}`,
    );
    return rows.length === 1;
  }

  async shiftNameTaken(tx: TenantTransaction, name: string, exceptId?: string): Promise<boolean> {
    const found = await tx.shift.findFirst({
      where: { ...LIVE, name: { equals: name, mode: 'insensitive' }, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createShift(
    tx: TenantTransaction,
    data: {
      tenantId: string;
      name: string;
      flexWindowMinutes?: number | null;
      halfDayPercent?: number;
      startMinute: number;
      endMinute: number;
      breakMinutes: number;
      graceMinutes: number;
      overtimeThresholdMinutes: number;
      weeklyOff: Weekday[];
    },
  ): Promise<ShiftRecord> {
    return tx.shift.create({ data, select: SHIFT_SELECT });
  }

  updateShift(tx: TenantTransaction, shiftId: string, data: Prisma.ShiftUpdateInput): Promise<ShiftRecord> {
    return tx.shift.update({ where: { id: shiftId }, data, select: SHIFT_SELECT });
  }

  async deactivateShift(tx: TenantTransaction, shiftId: string, at: Date): Promise<void> {
    await tx.shift.update({ where: { id: shiftId }, data: { deletedAt: at } });
  }

  /**
   * Assignments of the shift that have not ended. "Today" is the local date at the user's site, or in the
   * tenant's timezone when the user has no live site, at the given time.
   */
  async countLiveAssignments(tx: TenantTransaction, shiftId: string, now: Date): Promise<number> {
    const [row] = await tx.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM shift_assignments a
      JOIN users u ON u.id = a."userId"
      JOIN tenants t ON t.id = a."tenantId"
      LEFT JOIN sites s ON s.id = u."siteId" AND s."deletedAt" IS NULL
      WHERE a."shiftId" = ${shiftId}::uuid
        AND (a."endDate" IS NULL OR a."endDate" >= (${now}::timestamptz AT TIME ZONE COALESCE(s.timezone, t.timezone))::date)`;
    return row.count;
  }

  // ---------------------------------------------------------------- shift assignments

  /**
   * Locks the users' rows in id order, so writers of overlapping user sets queue instead of deadlocking, and
   * two assignments for one user are checked for overlap one after the other. NO KEY UPDATE leaves foreign-key
   * inserts that reference the users (KEY SHARE) unblocked. Unknown ids are left out.
   */
  currentShifts(tx: TenantTransaction, ids: string[] | null, now: Date, shiftId?: string) {
    return tx.$queryRaw<{ userId: string; id: string; name: string; startMinute: number; endMinute: number }[]>`
      SELECT a."userId", h.id, h.name, h."startMinute", h."endMinute"
      FROM shift_assignments a JOIN shifts h ON h.id = a."shiftId"
      JOIN users u ON u.id = a."userId" JOIN tenants t ON t.id = a."tenantId"
      LEFT JOIN sites s ON s.id = u."siteId" AND s."deletedAt" IS NULL
      WHERE h."deletedAt" IS NULL
      ${ids ? Prisma.sql`AND a."userId" = ANY(${ids}::uuid[])` : Prisma.empty}
      ${shiftId ? Prisma.sql`AND h.id = ${shiftId}::uuid` : Prisma.empty}
      AND (${now}::timestamptz AT TIME ZONE COALESCE(s.timezone, t.timezone))::date
        BETWEEN a."startDate" AND COALESCE(a."endDate", 'infinity'::date)`;
  }

  lockUsers(tx: TenantTransaction, userIds: readonly string[]): Promise<LockedUser[]> {
    return tx.$queryRaw<LockedUser[]>`
      SELECT locked.id::text AS id, locked.status::text AS status, COALESCE(s.timezone, t.timezone) AS timezone
      FROM (
        SELECT u.id, u.status, u."siteId", u."tenantId" FROM users u
        WHERE u.id = ANY(${[...userIds]}::uuid[])
        ORDER BY u.id
        FOR NO KEY UPDATE OF u
      ) locked
      JOIN tenants t ON t.id = locked."tenantId"
      LEFT JOIN sites s ON s.id = locked."siteId" AND s."deletedAt" IS NULL`;
  }

  /** Assignments of these users that share at least one date with [from, to]; a null end is open-ended. */
  findOverlaps(tx: TenantTransaction, userIds: readonly string[], from: Date, to: Date | null, exceptId?: string): Promise<OverlapRow[]> {
    return tx.shiftAssignment.findMany({
      where: {
        userId: { in: [...userIds] },
        ...(exceptId ? { id: { not: exceptId } } : {}),
        ...(to ? { startDate: { lte: to } } : {}),
        OR: [{ endDate: null }, { endDate: { gte: from } }],
      },
      select: { id: true, userId: true, shiftId: true, startDate: true, endDate: true },
      orderBy: [{ userId: 'asc' }, { startDate: 'asc' }],
      take: 100,
    });
  }

  async createAssignments(
    tx: TenantTransaction,
    rows: { id: string; tenantId: string; userId: string; shiftId: string; startDate: Date; endDate: Date | null }[],
  ): Promise<void> {
    await tx.shiftAssignment.createMany({ data: rows });
  }

  findAssignments(tx: TenantTransaction, ids: readonly string[]): Promise<AssignmentRecord[]> {
    return tx.shiftAssignment.findMany({ where: { id: { in: [...ids] } }, select: ASSIGNMENT_SELECT, orderBy: { userId: 'asc' } });
  }

  findAssignment(tx: TenantTransaction, id: string): Promise<AssignmentRecord | null> {
    return tx.shiftAssignment.findUnique({ where: { id }, select: ASSIGNMENT_SELECT });
  }

  listAssignments(tx: TenantTransaction, where: Prisma.ShiftAssignmentWhereInput, page: PageRequest): Promise<AssignmentRecord[]> {
    return tx.shiftAssignment.findMany({
      where: { AND: [where, afterDateCursor('startDate', page.after)] },
      select: ASSIGNMENT_SELECT,
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      take: page.limit + 1,
    });
  }

  updateAssignment(tx: TenantTransaction, id: string, data: { startDate?: Date; endDate?: Date | null }): Promise<AssignmentRecord> {
    return tx.shiftAssignment.update({ where: { id }, data, select: ASSIGNMENT_SELECT });
  }

  async deleteAssignment(tx: TenantTransaction, id: string): Promise<void> {
    await tx.shiftAssignment.delete({ where: { id } });
  }

  // ---------------------------------------------------------------- holidays

  listHolidays(tx: TenantTransaction, where: Prisma.HolidayWhereInput, page: PageRequest): Promise<HolidayRecord[]> {
    return tx.holiday.findMany({
      where: { AND: [where, afterDateCursor('date', page.after)] },
      select: HOLIDAY_SELECT,
      orderBy: [{ date: 'asc' }, { id: 'asc' }],
      take: page.limit + 1,
    });
  }

  findHoliday(tx: TenantTransaction, id: string): Promise<HolidayRecord | null> {
    return tx.holiday.findUnique({ where: { id }, select: HOLIDAY_SELECT });
  }

  async holidayExists(tx: TenantTransaction, siteId: string | null, date: Date, exceptId?: string): Promise<boolean> {
    const found = await tx.holiday.findFirst({
      where: { siteId, date, ...(exceptId ? { id: { not: exceptId } } : {}) },
      select: { id: true },
    });
    return found !== null;
  }

  createHoliday(tx: TenantTransaction, data: { tenantId: string; siteId: string | null; name: string; date: Date }): Promise<HolidayRecord> {
    return tx.holiday.create({ data, select: HOLIDAY_SELECT });
  }

  updateHoliday(tx: TenantTransaction, id: string, data: { name?: string; date?: Date }): Promise<HolidayRecord> {
    return tx.holiday.update({ where: { id }, data, select: HOLIDAY_SELECT });
  }

  async deleteHoliday(tx: TenantTransaction, id: string): Promise<void> {
    await tx.holiday.delete({ where: { id } });
  }

  /** A site with its legal entity, live or not, for scope checks on a site holiday. */
  siteUnit(tx: TenantTransaction, siteId: string): Promise<{ id: string; legalEntityId: string | null } | null> {
    return tx.site.findUnique({ where: { id: siteId }, select: { id: true, legalEntityId: true } });
  }

  /** Sites matching an org visibility filter, deactivated ones included, so their past holidays stay readable. */
  async siteIdsWhere(tx: TenantTransaction, where: Prisma.SiteWhereInput): Promise<string[]> {
    return (await tx.site.findMany({ where, select: { id: true } })).map((site) => site.id);
  }
}
