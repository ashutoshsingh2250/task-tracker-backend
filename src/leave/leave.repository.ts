import { Injectable } from '@nestjs/common';
import type { ApprovalStatus, DayPart, LeaveAccrual, LeaveApprovalStage, Prisma } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { fromDateColumn, toDateColumn } from '../attendance/attendance-rules.js';

const TYPE_SELECT = {
  id: true,
  tenantId: true,
  name: true,
  code: true,
  accrual: true,
  accrualDays: true,
  allowHalfDay: true,
  requiresHrApproval: true,
  active: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LeaveTypeSelect;

export type LeaveTypeRecord = Prisma.LeaveTypeGetPayload<{ select: typeof TYPE_SELECT }>;

const BALANCE_SELECT = {
  id: true,
  tenantId: true,
  userId: true,
  leaveTypeId: true,
  year: true,
  balanceDays: true,
  usedDays: true,
  creditedDays: true,
  manualDays: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LeaveBalanceSelect;

export type LeaveBalanceRecord = Prisma.LeaveBalanceGetPayload<{ select: typeof BALANCE_SELECT }>;

export interface NewLeaveType {
  tenantId: string;
  name: string;
  code: string;
  accrual: LeaveAccrual;
  accrualDays: number;
  allowHalfDay: boolean;
  requiresHrApproval: boolean;
  createdAt: Date;
}

const REQUEST_SELECT = {
  id: true,
  userId: true,
  leaveTypeId: true,
  startDate: true,
  endDate: true,
  startDayPart: true,
  endDayPart: true,
  days: true,
  reason: true,
  status: true,
  stage: true,
  decidedById: true,
  decidedAt: true,
  decisionNote: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.LeaveRequestSelect;

export type LeaveRequestRecord = Prisma.LeaveRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

const PENDING_SELECT = { ...REQUEST_SELECT, user: { select: { id: true, name: true, employeeCode: true, managerId: true } } } satisfies Prisma.LeaveRequestSelect;
const MINE_SELECT = { ...REQUEST_SELECT, leaveType: { select: { code: true, name: true, active: true } } } satisfies Prisma.LeaveRequestSelect;
export type MyLeaveRequestRecord = Prisma.LeaveRequestGetPayload<{ select: typeof MINE_SELECT }>;

const PENDING_WITH_TYPE_SELECT = { ...PENDING_SELECT, leaveType: { select: { code: true, name: true, active: true } } } satisfies Prisma.LeaveRequestSelect;
export type PendingLeaveRequestRecordWithTypes = Prisma.LeaveRequestGetPayload<{ select: typeof PENDING_WITH_TYPE_SELECT }>;

export type PendingLeaveRequestRecord = Prisma.LeaveRequestGetPayload<{ select: typeof PENDING_SELECT }>;

export interface NewLeaveRequest {
  tenantId: string;
  userId: string;
  leaveTypeId: string;
  startDate: string;
  endDate: string;
  startDayPart: DayPart;
  endDayPart: DayPart;
  days: number;
  reason: string | null;
  createdAt: Date;
}

/** The cursor after the previous page: createdAt (ISO) and id. */
export interface CreatedCursor {
  createdAt: Date;
  id: string;
}

@Injectable()
export class LeaveRepository {
  // ------------------------------------------------- leave types

  /** The tenant's leave-type lock, so name uniqueness and the active rule are checked against a stable set. */
  async lockTypes(tx: TenantTransaction, tenantId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'leave-types:' + tenantId}, 0))`;
  }

  listTypes(tx: TenantTransaction, includeInactive: boolean): Promise<LeaveTypeRecord[]> {
    const where = includeInactive ? {} : { active: true };
    return tx.leaveType.findMany({ where, orderBy: [{ name: 'asc' }, { id: 'asc' }], select: TYPE_SELECT });
  }

  async findType(tx: TenantTransaction, id: string): Promise<LeaveTypeRecord | null> {
    return tx.leaveType.findUnique({ where: { id }, select: TYPE_SELECT });
  }

  /** The code is unique among live types ignoring case only by the service check; the index backs exact duplicates. */
  async codeTaken(tx: TenantTransaction, code: string, excludeId?: string): Promise<boolean> {
    const row = await tx.leaveType.findFirst({ where: { code, ...(excludeId ? { id: { not: excludeId } } : {}) }, select: { id: true } });
    return row !== null;
  }

  async nameTaken(tx: TenantTransaction, name: string, excludeId?: string): Promise<boolean> {
    const row = await tx.leaveType.findFirst({ where: { name: { equals: name, mode: 'insensitive' }, ...(excludeId ? { id: { not: excludeId } } : {}) }, select: { id: true } });
    return row !== null;
  }

  /** Live requests that use the type, whatever their status. */
  async requestsUsingType(tx: TenantTransaction, typeId: string): Promise<number> {
    return tx.leaveRequest.count({ where: { leaveTypeId: typeId } });
  }

  createType(tx: TenantTransaction, data: NewLeaveType): Promise<LeaveTypeRecord> {
    return tx.leaveType.create({ data, select: TYPE_SELECT });
  }

  updateType(
    tx: TenantTransaction,
    id: string,
    data: { name?: string; accrual?: LeaveAccrual; accrualDays?: number; allowHalfDay?: boolean; requiresHrApproval?: boolean; active?: boolean },
  ): Promise<LeaveTypeRecord> {
    return tx.leaveType.update({ where: { id }, data, select: TYPE_SELECT });
  }

  // ------------------------------------------------- balances

  findBalance(tx: TenantTransaction, userId: string, leaveTypeId: string, year: number): Promise<LeaveBalanceRecord | null> {
    return tx.leaveBalance.findUnique({ where: { userId_leaveTypeId_year: { userId, leaveTypeId, year } }, select: BALANCE_SELECT });
  }

  /** The user's balances for a year, or all years when year is null. */
  balancesForUser(tx: TenantTransaction, userId: string, year: number | null): Promise<LeaveBalanceRecord[]> {
    const where: Prisma.LeaveBalanceWhereInput = { userId, ...(year === null ? {} : { year }) };
    return tx.leaveBalance.findMany({ where, select: BALANCE_SELECT, orderBy: [{ year: 'desc' }, { leaveTypeId: 'asc' }] });
  }

  /** Upserts a balance row and returns it. The row is the source of truth for a user + type + year. */
  async upsertBalance(tx: TenantTransaction, data: { tenantId: string; userId: string; leaveTypeId: string; year: number; balanceDays?: number; usedDays?: number }): Promise<LeaveBalanceRecord> {
    const created = await tx.leaveBalance.upsert({
      where: { userId_leaveTypeId_year: { userId: data.userId, leaveTypeId: data.leaveTypeId, year: data.year } },
      update: { ...(data.balanceDays !== undefined ? { balanceDays: data.balanceDays } : {}) },
      create: { tenantId: data.tenantId, userId: data.userId, leaveTypeId: data.leaveTypeId, year: data.year, balanceDays: data.balanceDays ?? 0, usedDays: data.usedDays ?? 0 },
      select: BALANCE_SELECT,
    });
    return created;
  }

  /** The years and type ids the worker's accrual sweep should touch: the current year and the year the user joined. */
  async balanceYearsForUser(tx: TenantTransaction, userId: string): Promise<number[]> {
    const rows = await tx.leaveBalance.findMany({ where: { userId }, select: { year: true } });
    return [...new Set(rows.map((row) => row.year))];
  }

  /** Writes the balance columns that changed. The caller holds the per-user-type-year advisory lock. */
  updateBalance(
    tx: TenantTransaction,
    id: string,
    data: { creditedDays?: number; manualDays?: number; usedDays?: number; balanceDays?: number },
  ): Promise<LeaveBalanceRecord> {
    return tx.leaveBalance.update({ where: { id }, data, select: BALANCE_SELECT });
  }
  // ------------------------------------------------- requests

  /** Serializes one user's new leave requests, so the overlap and balance checks cannot race. */
  async lockRequester(tx: TenantTransaction, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'leave-requester:' + userId}, 0))`;
  }

  createRequest(tx: TenantTransaction, data: NewLeaveRequest): Promise<LeaveRequestRecord> {
    return tx.leaveRequest.create({ data: { ...data, startDate: toDateColumn(data.startDate), endDate: toDateColumn(data.endDate) }, select: REQUEST_SELECT });
  }

  /** The user's own requests, newest first. */
  listMine(tx: TenantTransaction, userId: string, status: ApprovalStatus | undefined, limit: number, after: CreatedCursor | null): Promise<MyLeaveRequestRecord[]> {
    return tx.leaveRequest.findMany({
      where: { userId, ...(status ? { status } : {}), ...beforeCursor(after) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: MINE_SELECT,
    });
  }

  /** A page of the user's balances, newest year first, by the (year, id) cursor. */
  listBalancesPage(tx: TenantTransaction, userId: string, limit: number, after: { year: number; id: string } | null): Promise<LeaveBalanceRecord[]> {
    const afterClause = after ? { OR: [{ year: { lt: after.year } }, { year: after.year, id: { gt: after.id } }] } : {};
    return tx.leaveBalance.findMany({
      where: { userId, ...afterClause },
      orderBy: [{ year: 'desc' }, { id: 'asc' }],
      take: limit + 1,
      select: BALANCE_SELECT,
    });
  }

  /** The site's timezone, or null when the user has no live site. */
  async siteTimezone(tx: TenantTransaction, siteId: string | null): Promise<string | null> {
    if (siteId === null) {
      return null;
    }
    const site = await tx.site.findUnique({ where: { id: siteId, deletedAt: null }, select: { timezone: true } });
    return site?.timezone ?? null;
  }

  /** PENDING requests of the users in scope, the caller's own excluded, oldest first. */
  listPending(tx: TenantTransaction, users: Prisma.UserWhereInput, excludeUserId: string, limit: number, after: CreatedCursor | null): Promise<PendingLeaveRequestRecordWithTypes[]> {
    const afterCursor = after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {};
    return tx.leaveRequest.findMany({
      where: { status: 'PENDING', userId: { not: excludeUserId }, user: users, ...afterCursor },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: PENDING_WITH_TYPE_SELECT,
    });
  }

  /** The request, or null when it is not in this tenant. */
  async findRequest(tx: TenantTransaction, id: string): Promise<LeaveRequestRecord | null> {
    return tx.leaveRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /** The request row, locked FOR UPDATE until the transaction ends, so two approvers cannot both decide it. */
  async lockRequest(tx: TenantTransaction, id: string): Promise<LeaveRequestRecord | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM leave_requests WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) {
      return null;
    }
    return tx.leaveRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /**
   * Whether the actor is an HR approver for the HR stage: a holder of the HR Admin or Tenant Admin system
   * role (docs/DECISIONS.md, "Leave choices").
   */
  async isHrApprover(tx: TenantTransaction, actorId: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM role_assignments ra
      JOIN roles r ON r.id = ra."roleId"
      WHERE ra."userId" = ${actorId}::uuid AND r."systemKey" IN ('HR_ADMIN', 'TENANT_ADMIN')`;
    return (row?.n ?? 0) > 0;
  }

  /** The PENDING requests of a user for a type, for reserving their days against the balance. */
  pendingRequestsForType(tx: TenantTransaction, userId: string, leaveTypeId: string): Promise<LeaveRequestRecord[]> {
    return tx.leaveRequest.findMany({ where: { userId, leaveTypeId, status: 'PENDING' }, select: REQUEST_SELECT });
  }
  /**
   * Moves a PENDING request to its next status with a conditional update, so one decision wins: a concurrent
   * decider sees count 0 and gets a closed request. Returns null when it was no longer PENDING.
   */
  async closePending(
    tx: TenantTransaction,
    id: string,
    data: { status: Exclude<ApprovalStatus, 'PENDING'>; stage?: LeaveApprovalStage; decidedById?: string; decidedAt?: Date; decisionNote?: string | null },
  ): Promise<LeaveRequestRecord | null> {
    const { count } = await tx.leaveRequest.updateMany({ where: { id, status: 'PENDING' }, data });
    if (count === 0) {
      return null;
    }
    return tx.leaveRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /** Advances a PENDING request to the HR stage (still PENDING). Null if it was no longer PENDING. */
  async advanceToHrStage(tx: TenantTransaction, id: string): Promise<LeaveRequestRecord | null> {
    const { count } = await tx.leaveRequest.updateMany({ where: { id, status: 'PENDING', stage: 'MANAGER' }, data: { stage: 'HR' } });
    if (count === 0) {
      return null;
    }
    return tx.leaveRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /**
   * The user's approved leave ranges that overlap the candidate dates, for the overlap check. Only the
   * overlapping ones come back, with the range the service turns into concrete dates.
   */
  async overlappingApproved(tx: TenantTransaction, userId: string, start: string, end: string): Promise<LeaveRequestRecord[]> {
    return tx.leaveRequest.findMany({
      where: { userId, status: 'APPROVED', startDate: { lte: toDateColumn(end) }, endDate: { gte: toDateColumn(start) } },
      select: REQUEST_SELECT,
    });
  }

  /** A PENDING request of the user that overlaps the candidate dates, so two open ones cannot cover the same day. */
  async hasOpenOverlap(tx: TenantTransaction, userId: string, start: string, end: string, excludeId?: string): Promise<boolean> {
    const row = await tx.leaveRequest.findFirst({
      where: { userId, status: 'PENDING', ...(excludeId ? { id: { not: excludeId } } : {}), startDate: { lte: toDateColumn(end) }, endDate: { gte: toDateColumn(start) } },
      select: { id: true },
    });
    return row !== null;
  }

  /** The tenant-wide and site holidays on the given dates, for the overlap-against-holidays check. */
  async holidayDates(tx: TenantTransaction, siteId: string | null, start: string, end: string): Promise<string[]> {
    const rows = await tx.holiday.findMany({
      where: { date: { gte: toDateColumn(start), lte: toDateColumn(end) }, OR: [{ siteId: null }, ...(siteId ? [{ siteId }] : [])] },
      select: { date: true },
    });
    return rows.map((row) => fromDateColumn(row.date));
  }

  /** The user's active periods: the first start is the join date the accrual rules use. */
  activePeriods(tx: TenantTransaction, userId: string): Promise<{ startedAt: Date; endedAt: Date | null }[]> {
    return tx.userActivePeriod.findMany({ where: { userId }, select: { startedAt: true, endedAt: true }, orderBy: { startedAt: 'asc' } });
  }

  /** The tenant's default timezone, for the join-date and as-of-date rules. */
  async tenantTimezone(tx: TenantTransaction, tenantId: string): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return tenant.timezone;
  }

  /** The users' leave requests the team calendar shows: away dates and half days, without type or reason. */
  calendarPeople(tx: TenantTransaction, scope: Prisma.UserWhereInput, from: string, to: string, after: string | undefined, take: number) {
    return tx.user.findMany({
      where: { AND: [scope, { id: after ? { gt: after } : undefined, leaveRequests: { some: {
        status: 'APPROVED', endDate: { gte: toDateColumn(from) }, startDate: { lte: toDateColumn(to) },
      } } }] },
      select: { id: true }, orderBy: { id: 'asc' }, take,
    });
  }

  async teamLeaveRequests(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, from: string, to: string): Promise<{ id: string; userId: string; startDate: string; endDate: string; startDayPart: DayPart; endDayPart: DayPart }[]> {
    const rows = await tx.leaveRequest.findMany({
      where: { status: 'APPROVED', user: userWhere, endDate: { gte: toDateColumn(from) }, startDate: { lte: toDateColumn(to) } },
      orderBy: [{ startDate: 'asc' }, { id: 'asc' }],
      select: { id: true, userId: true, startDate: true, endDate: true, startDayPart: true, endDayPart: true },
    });
    return rows.map((row) => ({
      id: row.id,
      userId: row.userId,
      startDate: fromDateColumn(row.startDate),
      endDate: fromDateColumn(row.endDate),
      startDayPart: row.startDayPart,
      endDayPart: row.endDayPart,
    }));
  }
}

function beforeCursor(after: CreatedCursor | null) {
  return after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {};
}
