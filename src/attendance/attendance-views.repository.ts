import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { type AttendanceStatus, type AttendanceViewKind, Prisma, type PunchReviewDecision } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { toDateColumn, type WeekdayValue } from './attendance-rules.js';

/** Placement filters on the people listed. departmentIds is a department and every department under it. */
export interface PlacementFilter {
  teamId?: string;
  departmentIds?: string[];
}

/** Position after the last row of the previous board page. */
export interface BoardCursor {
  siteName: string;
  siteId: string;
  name: string;
  userId: string;
}

export interface BoardRow {
  punchId: string;
  userId: string;
  name: string;
  employeeCode: string | null;
  siteId: string | null;
  siteName: string | null;
  /** The punch site's timezone, or the tenant's: what dates the punch if it has no work date. */
  timezone: string;
  lastPunchAt: Date;
  status: 'ACCEPTED' | 'FLAGGED';
}

/** Position after the last row of the previous register page. */
export interface RegisterCursor {
  workDate: Date;
  name: string;
  id: string;
}

/** A stored day as the register shows it: no punch, position, or selfie. */
const REGISTER_SELECT = {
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
  reviewFlags: true,
  finalizedAt: true,
  user: { select: { id: true, name: true, employeeCode: true } },
} satisfies Prisma.AttendanceDaySelect;

export type RegisterRow = Prisma.AttendanceDayGetPayload<{ select: typeof REGISTER_SELECT }>;

/** A flagged punch as the queue shows it: accuracy and distance, but no position, device, or selfie key. */
const QUEUE_SELECT = {
  id: true,
  type: true,
  serverTime: true,
  occurredAt: true,
  workDate: true,
  flags: true,
  accuracyM: true,
  distanceM: true,
  withinGeofence: true,
  selfieKey: true,
  site: { select: { id: true, name: true } },
  user: { select: { id: true, name: true, employeeCode: true } },
} satisfies Prisma.PunchSelect;

export type QueueRow = Prisma.PunchGetPayload<{ select: typeof QUEUE_SELECT }>;

export interface ServerTimeCursor {
  serverTime: Date;
  id: string;
}

/** What a review needs to know about the punch. */
const REVIEW_TARGET_SELECT = {
  id: true,
  userId: true,
  status: true,
  source: true,
  workDate: true,
  selfieKey: true,
  reviews: { select: { id: true } },
} satisfies Prisma.PunchSelect;

export type ReviewTarget = Prisma.PunchGetPayload<{ select: typeof REVIEW_TARGET_SELECT }>;

const REVIEW_SELECT = {
  id: true,
  punchId: true,
  userId: true,
  reviewerId: true,
  decision: true,
  comment: true,
  createdAt: true,
} satisfies Prisma.PunchReviewSelect;

export type ReviewRecord = Prisma.PunchReviewGetPayload<{ select: typeof REVIEW_SELECT }>;

export interface NewReview {
  tenantId: string;
  punchId: string;
  userId: string;
  reviewerId: string;
  decision: PunchReviewDecision;
  comment: string;
  createdAt: Date;
}

/** A punch on the map: everything an approver needs to judge it, but not the selfie key. */
const MAP_PUNCH_SELECT = {
  id: true,
  type: true,
  serverTime: true,
  occurredAt: true,
  status: true,
  flags: true,
  rejectionReason: true,
  source: true,
  lat: true,
  lng: true,
  accuracyM: true,
  distanceM: true,
  withinGeofence: true,
  geofenceId: true,
  siteId: true,
  selfieKey: true,
  reviews: { select: { decision: true, reviewerId: true, createdAt: true } },
} satisfies Prisma.PunchSelect;

export type MapPunch = Prisma.PunchGetPayload<{ select: typeof MAP_PUNCH_SELECT }>;

const MAP_FENCE_SELECT = { id: true, name: true, centerLat: true, centerLng: true, radiusM: true, active: true } satisfies Prisma.GeofenceSelect;

export type MapFence = Prisma.GeofenceGetPayload<{ select: typeof MAP_FENCE_SELECT }>;

/** Manager and admin views of attendance, and flagged-punch reviews (deliverable 8e). */
@Injectable()
export class AttendanceViewsRepository {
  /** Timezone for the signed-in user's local work date. */
  async selfScheduleTimezone(tx: TenantTransaction, userId: string): Promise<string | null> {
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        tenant: { select: { timezone: true } },
        site: { select: { timezone: true, deletedAt: true } },
      },
    });
    if (!user) return null;
    return user.site && user.site.deletedAt === null ? user.site.timezone : user.tenant.timezone;
  }

  /** The signed-in user's shift assignment for one local work date. */
  async selfShiftAssignment(
    tx: TenantTransaction,
    userId: string,
    workDate: string,
  ): Promise<{
    assignment: { id: string; shift: { id: string; name: string; flexWindowMinutes: number | null; halfDayPercent: number; startMinute: number; endMinute: number; breakMinutes: number; graceMinutes: number; weeklyOff: WeekdayValue[] } } | null;
    day: { status: string; firstIn: Date | null; lastOut: Date | null; workedMinutes: number } | null;
    punches: { id: string; type: 'IN' | 'OUT'; occurredAt: Date; status: string; flags: string[] }[];
  }> {
    const date = toDateColumn(workDate);
    const assignment = await tx.shiftAssignment.findFirst({
      where: {
        userId,
        startDate: { lte: date },
        OR: [{ endDate: null }, { endDate: { gte: date } }],
        shift: { deletedAt: null },
      },
      orderBy: { startDate: 'desc' },
      select: {
        id: true,
        shift: { select: { id: true, name: true, flexWindowMinutes: true, halfDayPercent: true, startMinute: true, endMinute: true, breakMinutes: true, graceMinutes: true, weeklyOff: true } },
      },
    });
    const day = await tx.attendanceDay.findUnique({
      where: { userId_workDate: { userId, workDate: date } },
      select: { status: true, firstIn: true, lastOut: true, workedMinutes: true },
    });
    const punches = await tx.punch.findMany({
      where: { userId, workDate: date },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: { id: true, type: true, occurredAt: true, status: true, flags: true },
    });
    return { assignment, day, punches };
  }

  /** The ids of the users a scope filter and placement filter match. */
  async userIds(tx: TenantTransaction, users: Prisma.UserWhereInput, placement: PlacementFilter): Promise<string[]> {
    const rows = await tx.user.findMany({ where: { AND: [users, placementWhere(placement)] }, select: { id: true } });
    return rows.map((row) => row.id);
  }

  /**
   * Who may be checked in: users whose last counted device punch since `since` is a check-in, with that punch.
   * Whether its session is still open is the service's call (AttendanceDayService.sessionState). userIds null
   * means every user. Ordered by site name, site, name, user.
   */
  boardCandidates(
    tx: TenantTransaction,
    input: { since: Date; userIds: string[] | null; siteId?: string; placement: PlacementFilter; after: BoardCursor | null; limit: number },
  ): Promise<BoardRow[]> {
    const { since, userIds, siteId, placement, after, limit } = input;
    const afterCursor = after
      ? Prisma.sql`AND (COALESCE(s.name, ''), COALESCE(l."siteId"::text, ''), u.name, u.id) > (${after.siteName}, ${after.siteId}, ${after.name}, ${after.userId}::uuid)`
      : Prisma.empty;
    const departmentIds = placement.departmentIds ?? null;
    return tx.$queryRaw<BoardRow[]>`
      WITH last_counted AS (
        SELECT DISTINCT ON (p."userId") p.id, p."userId", p.type, p."occurredAt", p.status, p."siteId"
        FROM punches p
        WHERE p."serverTime" >= ${since}
          AND p.status IN ('ACCEPTED', 'FLAGGED') AND p.source <> 'REGULARIZATION'
          AND NOT EXISTS (SELECT 1 FROM punch_reviews r WHERE r."punchId" = p.id AND r.decision = 'REJECTED')
          AND (${userIds}::uuid[] IS NULL OR p."userId" = ANY(${userIds}::uuid[]))
        ORDER BY p."userId", p."serverTime" DESC, p.id DESC
      )
      SELECT l.id::text AS "punchId", l."userId"::text AS "userId", u.name, u."employeeCode", l."siteId"::text AS "siteId",
             s.name AS "siteName", COALESCE(s.timezone, t.timezone) AS timezone, l."occurredAt" AS "lastPunchAt", l.status::text AS status
      FROM last_counted l
      JOIN users u ON u.id = l."userId"
      JOIN tenants t ON t.id = u."tenantId"
      LEFT JOIN sites s ON s.id = l."siteId"
      WHERE l.type = 'IN'
        AND (${siteId ?? null}::uuid IS NULL OR l."siteId" = ${siteId ?? null}::uuid)
        AND (${placement.teamId ?? null}::uuid IS NULL OR u."teamId" = ${placement.teamId ?? null}::uuid)
        AND (${departmentIds}::uuid[] IS NULL OR u."departmentId" = ANY(${departmentIds}::uuid[]))
        ${afterCursor}
      ORDER BY COALESCE(s.name, ''), COALESCE(l."siteId"::text, ''), u.name, u.id
      LIMIT ${limit}`;
  }

  /** Stored days in [from, to] of the users in scope, by date, then name, then day. */
  register(
    tx: TenantTransaction,
    input: {
      users: Prisma.UserWhereInput;
      from: string;
      to: string;
      siteId?: string;
      placement: PlacementFilter;
      userId?: string;
      status?: AttendanceStatus;
      after: RegisterCursor | null;
      limit: number;
    },
  ): Promise<RegisterRow[]> {
    const { users, from, to, siteId, placement, userId, status, after, limit } = input;
    const afterCursor: Prisma.AttendanceDayWhereInput = after
      ? {
          OR: [
            { workDate: { gt: after.workDate } },
            { workDate: after.workDate, user: { name: { gt: after.name } } },
            { workDate: after.workDate, user: { name: after.name }, id: { gt: after.id } },
          ],
        }
      : {};
    return tx.attendanceDay.findMany({
      where: {
        AND: [
          { workDate: { gte: toDateColumn(from), lte: toDateColumn(to) } },
          { user: users },
          { user: { AND: [placementWhere(placement), siteId ? { siteId } : {}] } },
          userId ? { userId } : {},
          status ? { status } : {},
          afterCursor,
        ],
      },
      orderBy: [{ workDate: 'asc' }, { user: { name: 'asc' } }, { id: 'asc' }],
      take: limit + 1,
      select: REGISTER_SELECT,
    });
  }

  /** The approved regularization requests of the given user-dates: who, when, and whether superseded. No request text. */
  approvedCorrections(tx: TenantTransaction, days: readonly { userId: string; workDate: Date }[]): Promise<{ userId: string; workDate: Date; supersededByRequestId: string | null }[]> {
    if (days.length === 0) {
      return Promise.resolve([]);
    }
    return tx.regularizationRequest.findMany({
      where: { status: 'APPROVED', OR: days.map(({ userId, workDate }) => ({ userId, workDate })) },
      select: { userId: true, workDate: true, supersededByRequestId: true },
    });
  }

  /** Flagged device punches without a review, of the users in scope, the caller's own excluded, oldest first. */
  flaggedQueue(
    tx: TenantTransaction,
    input: { users: Prisma.UserWhereInput; excludeUserId: string; siteId?: string; placement: PlacementFilter; after: ServerTimeCursor | null; limit: number },
  ): Promise<QueueRow[]> {
    const { users, excludeUserId, siteId, placement, after, limit } = input;
    const afterCursor: Prisma.PunchWhereInput = after
      ? { OR: [{ serverTime: { gt: after.serverTime } }, { serverTime: after.serverTime, id: { gt: after.id } }] }
      : {};
    return tx.punch.findMany({
      where: {
        AND: [
          { status: 'FLAGGED', source: { not: 'REGULARIZATION' }, reviews: { none: {} }, userId: { not: excludeUserId } },
          { user: users },
          { user: placementWhere(placement) },
          siteId ? { siteId } : {},
          afterCursor,
        ],
      },
      orderBy: [{ serverTime: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: QUEUE_SELECT,
    });
  }

  findReviewTarget(tx: TenantTransaction, punchId: string): Promise<ReviewTarget | null> {
    return tx.punch.findUnique({ where: { id: punchId }, select: REVIEW_TARGET_SELECT });
  }

  /**
   * Inserts the review unless the punch already has one. Of concurrent reviews of one punch, the unique
   * punchId lets the first commit win; the others wait for it and get null.
   */
  async insertReview(tx: TenantTransaction, data: NewReview): Promise<ReviewRecord | null> {
    const id = randomUUID();
    const inserted = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO punch_reviews (id, "tenantId", "punchId", "userId", "reviewerId", decision, comment, "createdAt")
      VALUES (${id}::uuid, ${data.tenantId}::uuid, ${data.punchId}::uuid, ${data.userId}::uuid, ${data.reviewerId}::uuid,
              ${data.decision}::"PunchReviewDecision", ${data.comment}, ${data.createdAt})
      ON CONFLICT ("punchId") DO NOTHING
      RETURNING id::text AS id`;
    return inserted.length === 0 ? null : tx.punchReview.findUnique({ where: { id }, select: REVIEW_SELECT });
  }

  /** Every punch toward the date, any status or source, in the order they happened. */
  mapPunches(tx: TenantTransaction, userId: string, workDate: string): Promise<MapPunch[]> {
    return tx.punch.findMany({
      where: { userId, workDate: toDateColumn(workDate) },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: MAP_PUNCH_SELECT,
    });
  }

  /** The site's active geofences, and any geofence a punch was judged against (deactivated or not). */
  mapFences(tx: TenantTransaction, siteId: string | null, referencedIds: readonly string[]): Promise<MapFence[]> {
    return tx.geofence.findMany({
      where: { OR: [...(siteId ? [{ siteId, active: true }] : []), { id: { in: [...referencedIds] } }] },
      orderBy: { id: 'asc' },
      select: MAP_FENCE_SELECT,
    });
  }

  /** Serializes one viewer's views of one kind, so the limit cannot be passed by concurrent requests. */
  async lockViewer(tx: TenantTransaction, viewerId: string, kind: AttendanceViewKind): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`attendance-view:${viewerId}:${kind}`}, 0))`;
  }

  /** The viewer's views of this kind after `since`: how many, and when the oldest was. */
  async viewsSince(tx: TenantTransaction, viewerId: string, kind: AttendanceViewKind, since: Date): Promise<{ count: number; oldest: Date | null }> {
    const where = { viewerId, kind, createdAt: { gt: since } };
    const count = await tx.attendanceViewEvent.count({ where });
    const oldest = count === 0 ? null : await tx.attendanceViewEvent.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } });
    return { count, oldest: oldest?.createdAt ?? null };
  }

  async recordView(tx: TenantTransaction, data: { tenantId: string; viewerId: string; kind: AttendanceViewKind; createdAt: Date }): Promise<void> {
    await tx.attendanceViewEvent.create({ data, select: { id: true } });
  }
}

function placementWhere(placement: PlacementFilter): Prisma.UserWhereInput {
  return {
    ...(placement.teamId ? { teamId: placement.teamId } : {}),
    ...(placement.departmentIds ? { departmentId: { in: placement.departmentIds } } : {}),
  };
}
