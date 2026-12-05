import { Injectable } from '@nestjs/common';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { toDateColumn } from './attendance-rules.js';

export interface NewRecomputeRequest {
  tenantId: string;
  userId?: string | null;
  siteId?: string | null;
  from: string;
  to: string;
  reason: string;
}

export interface RecomputeRequestRow {
  id: string;
  userId: string | null;
  siteId: string | null;
  fromDate: string;
  toDate: string;
  cursorUserId: string | null;
}

export interface DayCandidate {
  userId: string;
  workDate: string;
}

export interface FinalizeCandidate extends DayCandidate {
  siteId: string | null;
  timezone: string;
}

/** Days the absence sweep looks back over, so a sweep missed for up to a month still catches up. */
export const ABSENCE_LOOKBACK_DAYS = 31;
/** Users per absence-detection chunk; each chunk is at most ABSENCE_LOOKBACK_DAYS dates per user. */
export const ABSENCE_USER_CHUNK = 50;
/** Days per finalization batch. */
export const FINALIZE_BATCH = 500;

@Injectable()
export class RecomputeRepository {
  async createRequest(tx: TenantTransaction, request: NewRecomputeRequest): Promise<void> {
    await tx.attendanceRecomputeRequest.create({
      data: {
        tenantId: request.tenantId,
        userId: request.userId ?? null,
        siteId: request.siteId ?? null,
        fromDate: toDateColumn(request.from),
        toDate: toDateColumn(request.to),
        reason: request.reason,
      },
    });
  }

  /** The oldest request no other worker holds, locked until the transaction ends. */
  async lockNextRequest(tx: TenantTransaction): Promise<RecomputeRequestRow | null> {
    const [row] = await tx.$queryRaw<RecomputeRequestRow[]>`
      SELECT id::text AS id, "userId"::text AS "userId", "siteId"::text AS "siteId",
             to_char("fromDate", 'YYYY-MM-DD') AS "fromDate", to_char("toDate", 'YYYY-MM-DD') AS "toDate",
             "cursorUserId"::text AS "cursorUserId"
      FROM attendance_recompute_requests
      ORDER BY "createdAt", id
      LIMIT 1
      FOR UPDATE SKIP LOCKED`;
    return row ?? null;
  }

  /**
   * The next users after the cursor that a tenant-wide or site request covers: users with an active period
   * overlapping the range (a day of slack each side for time zones), and for a site request, users placed
   * at the site or with counted punches there in the range.
   */
  async requestUsers(tx: TenantTransaction, request: RecomputeRequestRow, take: number): Promise<string[]> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text AS id
      FROM users u
      WHERE u.id > COALESCE(${request.cursorUserId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        AND EXISTS (SELECT 1 FROM user_active_periods ap
                    WHERE ap."userId" = u.id AND ap."startedAt" < ${request.toDate}::date + 2
                      AND (ap."endedAt" IS NULL OR ap."endedAt" >= ${request.fromDate}::date - 1))
        AND (${request.siteId}::uuid IS NULL
             OR u."siteId" = ${request.siteId}::uuid
             OR EXISTS (SELECT 1 FROM punches p
                        WHERE p."userId" = u.id AND p."siteId" = ${request.siteId}::uuid AND p.status <> 'REJECTED'
                          AND p."workDate" BETWEEN ${request.fromDate}::date AND ${request.toDate}::date))
      ORDER BY u.id
      LIMIT ${take}`;
    return rows.map((row) => row.id);
  }

  async advanceRequest(tx: TenantTransaction, id: string, cursorUserId: string): Promise<void> {
    await tx.attendanceRecomputeRequest.update({ where: { id }, data: { cursorUserId } });
  }

  async deleteRequest(tx: TenantTransaction, id: string): Promise<void> {
    await tx.attendanceRecomputeRequest.delete({ where: { id } });
  }

  /**
   * Dates with no attendance row yet for users with a shift assignment, inside both an assignment and an
   * active period (from the local date it started to the day before the local date it ended), up to the day
   * before the user's local today. Users are those with a period open or ended within the lookback, after
   * the cursor, ABSENCE_USER_CHUNK at a time. The caller still decides each date (closed, active on the
   * date, holiday, leave, week-off).
   */
  async absenceCandidates(tx: TenantTransaction, now: Date, cursorUserId: string | null): Promise<{ users: string[]; days: DayCandidate[] }> {
    const users = await tx.$queryRaw<{ id: string }[]>`
      SELECT u.id::text AS id FROM users u
      WHERE u.id > COALESCE(${cursorUserId}::uuid, '00000000-0000-0000-0000-000000000000'::uuid)
        AND EXISTS (SELECT 1 FROM user_active_periods ap
                    WHERE ap."userId" = u.id
                      AND (ap."endedAt" IS NULL OR ap."endedAt" >= ${now}::timestamptz - make_interval(days => ${ABSENCE_LOOKBACK_DAYS + 1}::int)))
        AND EXISTS (SELECT 1 FROM shift_assignments a WHERE a."userId" = u.id)
      ORDER BY u.id
      LIMIT ${ABSENCE_USER_CHUNK}`;
    if (users.length === 0) {
      return { users: [], days: [] };
    }
    const ids = users.map((user) => user.id);
    const days = await tx.$queryRaw<DayCandidate[]>`
      WITH people AS (
        SELECT u.id, COALESCE(s.timezone, t.timezone) AS tz,
               (${now}::timestamptz AT TIME ZONE COALESCE(s.timezone, t.timezone))::date AS today
        FROM users u
        JOIN tenants t ON t.id = u."tenantId"
        LEFT JOIN sites s ON s.id = u."siteId" AND s."deletedAt" IS NULL
        WHERE u.id = ANY(${ids}::uuid[])
      ),
      periods AS (
        SELECT ap."userId", (ap."startedAt" AT TIME ZONE p.tz)::date AS since, (ap."endedAt" AT TIME ZONE p.tz)::date AS until
        FROM user_active_periods ap JOIN people p ON p.id = ap."userId"
      )
      SELECT DISTINCT p.id::text AS "userId", to_char(d.day, 'YYYY-MM-DD') AS "workDate"
      FROM people p
      JOIN shift_assignments a ON a."userId" = p.id
      JOIN periods ap ON ap."userId" = p.id
      CROSS JOIN LATERAL generate_series(
        GREATEST(a."startDate", ap.since, p.today - ${ABSENCE_LOOKBACK_DAYS}::int),
        LEAST(COALESCE(a."endDate", p.today - 1), p.today - 1, COALESCE(ap.until - 1, p.today - 1)),
        interval '1 day') AS d(day)
      WHERE NOT EXISTS (SELECT 1 FROM attendance_days ad WHERE ad."userId" = p.id AND ad."workDate" = d.day::date)
      ORDER BY 1, 2`;
    return { users: ids, days };
  }

  /**
   * Unfinalized days on or before `latest`, after the (workDate, userId) key, oldest first, with the site
   * and timezone the day belongs to (as PunchRepository.daySite decides).
   */
  finalizeCandidates(tx: TenantTransaction, latest: string, after: DayCandidate | null): Promise<FinalizeCandidate[]> {
    return tx.$queryRaw<FinalizeCandidate[]>`
      SELECT d."userId"::text AS "userId", to_char(d."workDate", 'YYYY-MM-DD') AS "workDate",
             s.id::text AS "siteId", COALESCE(s.timezone, t.timezone) AS timezone
      FROM attendance_days d
      JOIN users u ON u.id = d."userId"
      JOIN tenants t ON t.id = d."tenantId"
      LEFT JOIN sites s ON s.id = COALESCE(
        (SELECT p."siteId" FROM punches p
         WHERE p."userId" = d."userId" AND p."workDate" = d."workDate" AND p."siteId" IS NOT NULL
         ORDER BY p."serverTime", p.id LIMIT 1),
        (SELECT us.id FROM sites us WHERE us.id = u."siteId" AND us."deletedAt" IS NULL))
      WHERE d."finalizedAt" IS NULL AND d."workDate" <= ${latest}::date
        AND (${after?.workDate ?? null}::date IS NULL
             OR (d."workDate", d."userId") > (${after?.workDate ?? null}::date, ${after?.userId ?? null}::uuid))
      ORDER BY d."workDate", d."userId"
      LIMIT ${FINALIZE_BATCH}`;
  }
}