import { Injectable } from '@nestjs/common';
import { localDate } from '../common/timezone.js';
import {
  type OutsideFencePolicy,
  Prisma,
  type PunchFlag,
  type PunchRejectionReason,
  type PunchStatus,
  type PunchType,
  type Weekday,
} from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { ApprovedLeave, DayResult, ShiftTiming, StoredDayPunch } from './attendance-day.js';
import { fromDateColumn, toDateColumn } from './attendance-rules.js';

const PUNCH_SELECT = {
  id: true,
  userId: true,
  type: true,
  serverTime: true,
  occurredAt: true,
  clientTime: true,
  lat: true,
  lng: true,
  accuracyM: true,
  geofenceId: true,
  withinGeofence: true,
  distanceM: true,
  status: true,
  flags: true,
  rejectionReason: true,
  source: true,
  selfieKey: true,
  siteId: true,
  workDate: true,
  regularizationRequestId: true,
  createdAt: true,
} satisfies Prisma.PunchSelect;

export type PunchRecord = Prisma.PunchGetPayload<{ select: typeof PUNCH_SELECT }>;

/** The date a punch counts toward. Punches from before work dates were stored fall back to their local date. */
export function punchWorkDate(punch: Pick<PunchRecord, 'workDate' | 'serverTime'>, timezone: string): string {
  return punch.workDate ? fromDateColumn(punch.workDate) : localDate(punch.serverTime, timezone);
}

const DAY_SELECT = {
  id: true,
  workDate: true,
  status: true,
  firstIn: true,
  lastOut: true,
  workedMinutes: true,
  lateMinutes: true,
  earlyOutMinutes: true,
  overtimeMinutes: true,
  breakMinutes: true,
  punchCount: true,
  computedAt: true,
  shiftId: true,
  shiftFlexWindowMinutes: true,
  shiftHalfDayPercent: true,
  shiftStartMinute: true,
  shiftEndMinute: true,
  shiftBreakMinutes: true,
  shiftGraceMinutes: true,
  shiftOvertimeThresholdMinutes: true,
  shiftWeeklyOff: true,
  reviewFlags: true,
  finalizedAt: true,
} satisfies Prisma.AttendanceDaySelect;

export type DayRecord = Prisma.AttendanceDayGetPayload<{ select: typeof DAY_SELECT }>;

export interface PunchActor {
  id: string;
  status: string;
  siteId: string | null;
  consentAt: Date | null;
  tenantTimezone: string;
}

export interface NewPunch {
  tenantId: string;
  userId: string;
  type: PunchType;
  serverTime: Date;
  clientTime: Date;
  lat: number;
  lng: number;
  accuracyM: number;
  geofenceId: string | null;
  withinGeofence: boolean;
  distanceM: number | null;
  deviceId: string | null;
  ip: string | null;
  userAgent: string | null;
  status: PunchStatus;
  flags: PunchFlag[];
  rejectionReason: PunchRejectionReason | null;
  idempotencyKey: string;
  selfieKey: string | null;
  siteId: string | null;
  workDate: string;
}

/** A punch a regularization approval created: when it happened, as approved, and nothing about a device. */
export interface NewRegularizationPunch {
  tenantId: string;
  userId: string;
  type: PunchType;
  serverTime: Date;
  occurredAt: Date;
  siteId: string | null;
  workDate: string;
  regularizationRequestId: string;
}

/** A punch as an approver sees it: no position, accuracy, device, or selfie. */
export interface ReviewPunch {
  id: string;
  type: PunchType;
  serverTime: Date;
  occurredAt: Date;
  status: PunchStatus;
  flags: PunchFlag[];
  rejectionReason: PunchRejectionReason | null;
  source: string;
  regularizationRequestId: string | null;
}

/** A counted punch of a date, as the day is computed from it. */
export interface DayPunchRecord extends StoredDayPunch {
  type: PunchType;
  siteId: string | null;
}

/** Punches that count toward attendance: not rejected by the evaluation, and not rejected by a reviewer. */
export const COUNTED = {
  status: { in: ['ACCEPTED', 'FLAGGED'] as PunchStatus[] },
  reviews: { none: { decision: 'REJECTED' as const } },
} satisfies Prisma.PunchWhereInput;

/** Punches made on a device. Regularization punches never take part in the punch evaluation. */
export const DEVICE = { source: { not: 'REGULARIZATION' as const } };

/** How far back the recompute sweep looks for days that missed their recompute. */
export const SWEEP_LOOKBACK_DAYS = 7;
export const SWEEP_BATCH = 500;

@Injectable()
export class PunchRepository {
  /**
   * The punching user, locked FOR NO KEY UPDATE so one user's punches are evaluated one at a time (state,
   * duplicate, and idempotency checks cannot race). NO KEY UPDATE lets inserts that reference the user go on.
   */
  async lockActor(tx: TenantTransaction, userId: string): Promise<PunchActor | null> {
    const [row] = await tx.$queryRaw<PunchActor[]>`
      SELECT u.id::text AS id, u.status::text AS status, u."siteId"::text AS "siteId", u."consentAt",
             t.timezone AS "tenantTimezone"
      FROM users u JOIN tenants t ON t.id = u."tenantId"
      WHERE u.id = ${userId}::uuid
      FOR SHARE OF t
      FOR NO KEY UPDATE OF u`;
    return row ?? null;
  }

  findByKey(tx: TenantTransaction, userId: string, idempotencyKey: string): Promise<PunchRecord | null> {
    return tx.punch.findUnique({ where: { userId_idempotencyKey: { userId, idempotencyKey } }, select: PUNCH_SELECT });
  }

  async selfieUsed(tx: TenantTransaction, selfieKey: string): Promise<boolean> {
    return (await tx.punch.findUnique({ where: { selfieKey }, select: { id: true } })) !== null;
  }

  findPunch(tx: TenantTransaction, id: string): Promise<PunchRecord | null> {
    return tx.punch.findUnique({ where: { id }, select: PUNCH_SELECT });
  }

  /**
   * The user's latest counted punch made on a device: what the state and duplicate checks compare with, and
   * the previous position for the travel check.
   */
  lastCounted(tx: TenantTransaction, userId: string): Promise<PunchRecord | null> {
    return tx.punch.findFirst({ where: { userId, ...COUNTED, ...DEVICE }, orderBy: [{ serverTime: 'desc' }, { id: 'desc' }], select: PUNCH_SELECT });
  }

  /** The user's latest punches made on a device (any status), newest first, for the static-location check. */
  recentDevicePunches(tx: TenantTransaction, userId: string, take: number): Promise<PunchRecord[]> {
    return tx.punch.findMany({
      where: { userId, ...DEVICE },
      orderBy: [{ serverTime: 'desc' }, { id: 'desc' }],
      take,
      select: PUNCH_SELECT,
    });
  }

  activeFences(tx: TenantTransaction, siteId: string): Promise<{ id: string; centerLat: Prisma.Decimal; centerLng: Prisma.Decimal; radiusM: number }[]> {
    return tx.geofence.findMany({
      where: { siteId, active: true },
      select: { id: true, centerLat: true, centerLng: true, radiusM: true },
      orderBy: { id: 'asc' },
    });
  }

  insertPunch(tx: TenantTransaction, data: NewPunch): Promise<PunchRecord> {
    return tx.punch.create({
      data: {
        ...data,
        source: 'WEB',
        occurredAt: data.serverTime,
        lat: new Prisma.Decimal(data.lat.toFixed(6)),
        lng: new Prisma.Decimal(data.lng.toFixed(6)),
        workDate: toDateColumn(data.workDate),
      },
      select: PUNCH_SELECT,
    });
  }

  insertRegularizationPunch(tx: TenantTransaction, data: NewRegularizationPunch): Promise<PunchRecord> {
    return tx.punch.create({
      data: { ...data, source: 'REGULARIZATION', status: 'ACCEPTED', flags: [], workDate: toDateColumn(data.workDate) },
      select: PUNCH_SELECT,
    });
  }

  /** Every punch toward a work date (any status or source), in the order they happened, for an approver. */
  reviewPunches(tx: TenantTransaction, userId: string, workDate: string): Promise<ReviewPunch[]> {
    return tx.punch.findMany({
      where: { userId, workDate: toDateColumn(workDate) },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { id: true, type: true, serverTime: true, occurredAt: true, status: true, flags: true, rejectionReason: true, source: true, regularizationRequestId: true },
    });
  }

  /** The shift each date in [from, to] falls under for the user, from their assignments (deactivated shifts included). */
  async shiftsBetween(tx: TenantTransaction, userId: string, from: string, to: string): Promise<Map<string, ShiftTiming>> {
    const assignments = await tx.shiftAssignment.findMany({
      where: {
        userId,
        startDate: { lte: toDateColumn(to) },
        OR: [{ endDate: null }, { endDate: { gte: toDateColumn(from) } }],
      },
      select: {
        startDate: true,
        endDate: true,
        shift: {
          select: { id: true, flexWindowMinutes: true, halfDayPercent: true, startMinute: true, endMinute: true, breakMinutes: true, graceMinutes: true, overtimeThresholdMinutes: true, weeklyOff: true },
        },
      },
    });
    const byDate = new Map<string, ShiftTiming>();
    for (let date = from; date <= to; date = nextDate(date)) {
      const match = assignments.find((a) => fromDateColumn(a.startDate) <= date && (a.endDate === null || fromDateColumn(a.endDate) >= date));
      if (match) {
        const { shift } = match;
        byDate.set(date, {
          shiftId: shift.id,
          flexWindowMinutes: shift.flexWindowMinutes,
          halfDayPercent: shift.halfDayPercent,
          startMinute: shift.startMinute,
          endMinute: shift.endMinute,
          breakMinutes: shift.breakMinutes,
          graceMinutes: shift.graceMinutes,
          overtimeThresholdMinutes: shift.overtimeThresholdMinutes,
          weeklyOff: shift.weeklyOff,
        });
      }
    }
    return byDate;
  }

  /** Counted punches toward a work date, device and regularization, in the order they happened. */
  async dayPunches(tx: TenantTransaction, userId: string, workDate: string): Promise<DayPunchRecord[]> {
    const rows = await tx.punch.findMany({
      where: { userId, workDate: toDateColumn(workDate), ...COUNTED },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: {
        type: true,
        occurredAt: true,
        siteId: true,
        source: true,
        regularizationRequestId: true,
        createdAt: true,
        regularizationRequest: { select: { supersededByRequestId: true } },
      },
    });
    return rows.map(({ regularizationRequest, ...punch }) => ({ ...punch, superseded: (regularizationRequest?.supersededByRequestId ?? null) !== null }));
  }

  /** The site a day belongs to: its first punch's site, else the user's live site. With its timezone, or the tenant's. */
  async daySite(tx: TenantTransaction, userId: string, workDate: string): Promise<{ siteId: string | null; timezone: string }> {
    const [row] = await tx.$queryRaw<{ siteId: string | null; timezone: string }[]>`
      SELECT s.id::text AS "siteId", COALESCE(s.timezone, t.timezone) AS timezone
      FROM users u
      JOIN tenants t ON t.id = u."tenantId"
      LEFT JOIN sites s ON s.id = COALESCE(
        (SELECT p."siteId" FROM punches p
         WHERE p."userId" = u.id AND p."workDate" = ${workDate}::date AND p."siteId" IS NOT NULL
         ORDER BY p."occurredAt", p.id LIMIT 1),
        (SELECT us.id FROM sites us WHERE us.id = u."siteId" AND us."deletedAt" IS NULL))
      WHERE u.id = ${userId}::uuid`;
    return row ?? { siteId: null, timezone: 'UTC' };
  }

  /**
   * The holiday, the approved leave touching the date (any day part), whether a regularization request for it
   * is open, and whether a reviewer rejected one of its device punches.
   */
  async dayContext(
    tx: TenantTransaction,
    userId: string,
    workDate: string,
    siteId: string | null,
  ): Promise<{ holiday: boolean; leaves: ApprovedLeave[]; regularizationPending: boolean; rejectedOnReview: boolean }> {
    const date = toDateColumn(workDate);
    const holiday = await tx.holiday.findFirst({ where: { date, OR: [{ siteId: null }, ...(siteId ? [{ siteId }] : [])] }, select: { id: true } });
    const leaves = await tx.leaveRequest.findMany({
      where: { userId, status: 'APPROVED', startDate: { lte: date }, endDate: { gte: date } },
      select: { startDate: true, endDate: true, startDayPart: true, endDayPart: true },
    });
    const pending = await tx.regularizationRequest.findFirst({ where: { userId, workDate: date, status: 'PENDING' }, select: { id: true } });
    const rejected = await tx.punch.findFirst({ where: { userId, workDate: date, ...DEVICE, reviews: { some: { decision: 'REJECTED' } } }, select: { id: true } });
    return {
      holiday: holiday !== null,
      leaves: leaves.map((leave) => ({ ...leave, startDate: fromDateColumn(leave.startDate), endDate: fromDateColumn(leave.endDate) })),
      regularizationPending: pending !== null,
      rejectedOnReview: rejected !== null,
    };
  }

  /** The user's active periods, oldest first: what decides whether the user counts as active on a date. */
  activePeriods(tx: TenantTransaction, userId: string): Promise<{ startedAt: Date; endedAt: Date | null }[]> {
    return tx.userActivePeriod.findMany({ where: { userId }, select: { startedAt: true, endedAt: true }, orderBy: { startedAt: 'asc' } });
  }

  /** The tenant settings and site columns the attendance policy is resolved from. */
  async policySources(
    tx: TenantTransaction,
    tenantId: string,
    siteId: string | null,
  ): Promise<{ settings: Prisma.JsonValue; site: { outsideFencePolicy: OutsideFencePolicy | null; attendancePolicy: Prisma.JsonValue } | null }> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    const site = siteId ? await tx.site.findUnique({ where: { id: siteId }, select: { outsideFencePolicy: true, attendancePolicy: true } }) : null;
    return { settings: tenant.settings, site };
  }

  findDay(tx: TenantTransaction, userId: string, workDate: string): Promise<DayRecord | null> {
    return tx.attendanceDay.findUnique({ where: { userId_workDate: { userId, workDate: toDateColumn(workDate) } }, select: DAY_SELECT });
  }

  /** Serializes recomputes of one user's day. */
  async lockDay(tx: TenantTransaction, userId: string, workDate: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance-day:${userId}:${workDate}`}, 0))`;
  }

  upsertDay(
    tx: TenantTransaction,
    key: { tenantId: string; userId: string; workDate: string },
    day: DayResult & { punchCount: number; computedAt: Date },
    shift: ShiftTiming | null,
  ): Promise<DayRecord> {
    const values = {
      status: day.status,
      firstIn: day.firstIn,
      lastOut: day.lastOut,
      workedMinutes: day.workedMinutes,
      lateMinutes: day.lateMinutes,
      earlyOutMinutes: day.earlyOutMinutes,
      overtimeMinutes: day.overtimeMinutes,
      breakMinutes: day.breakMinutes,
      punchCount: day.punchCount,
      computedAt: day.computedAt,
      shiftId: shift?.shiftId ?? null,
      shiftFlexWindowMinutes: shift?.flexWindowMinutes ?? null,
      shiftHalfDayPercent: shift?.halfDayPercent ?? null,
      shiftStartMinute: shift?.startMinute ?? null,
      shiftEndMinute: shift?.endMinute ?? null,
      shiftBreakMinutes: shift?.breakMinutes ?? null,
      shiftGraceMinutes: shift?.graceMinutes ?? null,
      shiftOvertimeThresholdMinutes: shift?.overtimeThresholdMinutes ?? null,
      shiftWeeklyOff: (shift?.weeklyOff ?? []) as Weekday[],
      reviewFlags: day.reviewFlags,
    };
    return tx.attendanceDay.upsert({
      where: { userId_workDate: { userId: key.userId, workDate: toDateColumn(key.workDate) } },
      create: { tenantId: key.tenantId, userId: key.userId, workDate: toDateColumn(key.workDate), ...values },
      update: values,
      select: DAY_SELECT,
    });
  }

  /** Marks a day final. Only finalization, and a regularization approval or punch rejection on a finalized day, call this. */
  finalizeDay(tx: TenantTransaction, id: string, at: Date): Promise<DayRecord> {
    return tx.attendanceDay.update({ where: { id }, data: { finalizedAt: at }, select: DAY_SELECT });
  }

  /**
   * Recent days whose stored punch count differs from the counted punches stored for them, or that have no
   * row yet: their recompute was missed (for example, Redis was down when the punch was saved). Finalized
   * days are left alone.
   */
  staleDays(tx: TenantTransaction, today: string): Promise<{ userId: string; workDate: string }[]> {
    return tx.$queryRaw<{ userId: string; workDate: string }[]>`
      SELECT p."userId"::text AS "userId", to_char(p."workDate", 'YYYY-MM-DD') AS "workDate"
      FROM punches p
      LEFT JOIN attendance_days d ON d."userId" = p."userId" AND d."workDate" = p."workDate"
      WHERE p."workDate" >= ${today}::date - ${SWEEP_LOOKBACK_DAYS}::int AND p.status <> 'REJECTED' AND d."finalizedAt" IS NULL
        AND NOT EXISTS (SELECT 1 FROM punch_reviews r WHERE r."punchId" = p.id AND r.decision = 'REJECTED')
      GROUP BY p."userId", p."workDate", d."punchCount"
      HAVING d."punchCount" IS NULL OR d."punchCount" <> count(*)
      ORDER BY p."workDate", p."userId"
      LIMIT ${SWEEP_BATCH}`;
  }
}

/** The stored shift snapshot of a day, or null when the day was computed without a shift. */
export function daySnapshot(day: DayRecord): ShiftTiming | null {
  if (!day.shiftId || day.shiftStartMinute === null || day.shiftEndMinute === null) {
    return null;
  }
  return {
    shiftId: day.shiftId,
    flexWindowMinutes: day.shiftFlexWindowMinutes,
    halfDayPercent: day.shiftHalfDayPercent ?? 50,
    startMinute: day.shiftStartMinute,
    endMinute: day.shiftEndMinute,
    breakMinutes: day.shiftBreakMinutes ?? 0,
    graceMinutes: day.shiftGraceMinutes ?? 0,
    overtimeThresholdMinutes: day.shiftOvertimeThresholdMinutes ?? 0,
    weeklyOff: day.shiftWeeklyOff,
  };
}

function nextDate(date: string): string {
  const next = toDateColumn(date);
  next.setUTCDate(next.getUTCDate() + 1);
  return fromDateColumn(next);
}
