import { Inject, Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type NameCursor, type Page, pageRequest, toKeyedPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { addDays, localDate } from '../common/timezone.js';
import { hasOpenSession } from '../geo/punch-evaluation.js';
import type { AttendanceStatus, AttendanceViewKind } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange } from './attendance-common.js';
import { AttendanceDayService } from './attendance-day.service.js';
import { formatLocalTime, fromDateColumn, isCalendarDate, toDateColumn, workingDaysFor, type WeekdayValue } from './attendance-rules.js';
import {
  AttendanceViewsRepository,
  type BoardCursor,
  type BoardRow,
  type MapFence,
  type MapPunch,
  type PlacementFilter,
  type QueueRow,
  type RegisterCursor,
  type RegisterRow,
  type ServerTimeCursor,
} from './attendance-views.repository.js';
import { MAX_REGISTER_DAYS } from './attendance-views.dto.js';
import { SelfieStorageUnavailableError, ViewLimitError } from './attendance.errors.js';
import { computeAttendanceDay, shiftWindow } from './attendance-day.js';
import { PunchRepository } from './punch.repository.js';
import { type StoredDayView, storedDayView } from './regularization.service.js';
import { SELFIE_VIEW_TTL_SECONDS, SelfieStorage } from './selfie-storage.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

/** Views per viewer in any VIEW_WINDOW_MINUTES, counted in the database (attendance_view_events). */
export const VIEW_LIMITS: Record<AttendanceViewKind, number> = { SELFIE: 30, MAP: 60 };
export const VIEW_WINDOW_MINUTES = 10;
/**
 * How far back the board looks for a check-in that may still be open. A work date closes by its shift end
 * (at most a day after it starts) plus the buffer (at most 12 hours), or the next local midnight, so a
 * check-in older than this is always closed.
 */
const BOARD_LOOKBACK_HOURS = 96;

interface PlacementQuery {
  limit?: string;
  cursor?: string;
  siteId?: string;
  teamId?: string;
  departmentId?: string;
}

export interface RegisterQuery extends PlacementQuery {
  from: string;
  to: string;
  userId?: string;
  status?: AttendanceStatus;
}

export interface LiveBoardEntry {
  userId: string;
  name: string;
  employeeCode: string | null;
  siteId: string | null;
  siteName: string | null;
  lastPunchAt: string;
  flagged: boolean;
}

/** Whether an approved correction is in force for the day, and how many earlier ones it superseded. No request text. */
export interface RegularizationSummary {
  applied: boolean;
  supersededCount: number;
}

export interface RegisterEntry extends StoredDayView {
  id: string;
  user: { id: string; name: string; employeeCode: string | null };
  regularization: RegularizationSummary;
}

export interface MyScheduleView {
  flexible?: { requiredMinutes: number; workedMinutes: number; remainingMinutes: number; expectedOut: string | null };
  workDate: string;
  timezone: string;
  day: { status: string; firstIn: string | null; lastOut: string | null; workedMinutes: number } | null;
  punches: { id: string; type: 'IN' | 'OUT'; occurredAt: string; status: string; flags: string[] }[];
  shift: {
    id: string;
    name: string;
    flexWindowMinutes: number | null;
    halfDayPercent: number;
    startTime: string;
    endTime: string;
    breakMinutes: number;
    graceMinutes: number;
    workingDays: WeekdayValue[];
  } | null;
}

/** A flagged punch in the queue: no position, device, or selfie key. */
export interface FlaggedPunchView {
  id: string;
  user: { id: string; name: string; employeeCode: string | null };
  type: 'IN' | 'OUT';
  serverTime: string;
  workDate: string | null;
  flags: string[];
  accuracyM: number | null;
  distanceM: number | null;
  withinGeofence: boolean | null;
  hasSelfie: boolean;
  site: { id: string; name: string } | null;
}

export interface DayMapView {
  userId: string;
  workDate: string;
  siteId: string | null;
  timezone: string;
  punches: ReturnType<typeof mapPunchView>[];
  geofences: ReturnType<typeof mapFenceView>[];
}

/**
 * Manager and admin attendance views (PROJECT_SPEC.md Section 8.3.5; docs/DECISIONS.md, "Attendance views and
 * flagged-punch review"). The board, register, and queue never carry a position or a selfie key; the map and
 * the selfie link do, and every read of them by someone else is audited and limited per viewer.
 */
@Injectable()
export class AttendanceViewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceViewsRepository,
    private readonly punches: PunchRepository,
    private readonly days: AttendanceDayService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
    @Inject(SelfieStorage) private readonly selfies: SelfieStorage,
  ) {}

  /** The authenticated user's assigned shift for the current site-local work date. */
  async mySchedule(ctx: AuthContext): Promise<MyScheduleView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const timezone = await this.repo.selfScheduleTimezone(tx, ctx.userId);
      if (!timezone) throw new NotFoundError('The signed-in user was not found.');
      const now = this.clock.now();
      const { last, closesAt } = await this.days.sessionState(tx, ctx.tenantId, ctx.userId, timezone);
      const open = hasOpenSession(last, now, closesAt);
      const workDate = open && last?.workDate ? fromDateColumn(last.workDate) : localDate(now, timezone);
      const { assignment, day, punches } = await this.repo.selfShiftAssignment(tx, ctx.userId, workDate);
      const evaluation = await this.days.evaluate(tx, ctx.tenantId, ctx.userId, workDate);
      const shift = evaluation.shift;
      let flexible: MyScheduleView['flexible'];
      if (shift?.flexWindowMinutes != null) {
        const requiredMinutes = shiftWindow(workDate, timezone, shift).netMinutes;
        // Preview an OUT without persisting it. Reuse the same pairing and minimum-break rule.
        const preview = open ? computeAttendanceDay({
          workDate, timezone, shift, punches: [...evaluation.punches, { type: 'OUT', occurredAt: now }],
          active: true, holiday: false, onLeave: false, closed: false, regularizationPending: false, rejectedOnReview: false,
        }) : evaluation.result;
        const remainingMinutes = Math.max(0, requiredMinutes - preview.workedMinutes);
        const first = preview.firstIn;
        const expected = first && first.getTime() + (requiredMinutes + Math.max(shift.breakMinutes, preview.breakMinutes)) * 60_000;
        flexible = { requiredMinutes, workedMinutes: preview.workedMinutes, remainingMinutes, expectedOut: expected ? new Date(expected).toISOString() : null };
      }
      return {
        ...(flexible ? { flexible } : {}),
        workDate,
        timezone,
        day: day ? { status: day.status, firstIn: day.firstIn?.toISOString() ?? null, lastOut: day.lastOut?.toISOString() ?? null, workedMinutes: day.workedMinutes } : null,
        punches: punches.map((punch) => ({ ...punch, occurredAt: punch.occurredAt.toISOString() })),
        shift: assignment ? {
          id: assignment.shift.id,
          name: assignment.shift.name,
          flexWindowMinutes: assignment.shift.flexWindowMinutes ?? null,
          halfDayPercent: assignment.shift.halfDayPercent ?? 50,
          startTime: formatLocalTime(assignment.shift.startMinute),
          endTime: formatLocalTime(assignment.shift.endMinute),
          breakMinutes: assignment.shift.breakMinutes,
          graceMinutes: assignment.shift.graceMinutes,
          workingDays: workingDaysFor(assignment.shift.weeklyOff),
        } : null,
      };
    });
  }

  /**
   * Who is checked in now, decided as the punch state check decides it: the last counted device punch is a
   * check-in whose work date has not closed (AttendanceDayService.sessionState, hasOpenSession). Candidates
   * are read in batches and the closed ones dropped until the page is full.
   */
  async liveBoard(ctx: AuthContext, access: Access, query: PlacementQuery): Promise<Page<LiveBoardEntry> & { asOf: string }> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'attendance:read');
      const userIds = Object.keys(users).length === 0 ? null : await this.repo.userIds(tx, users, {});
      const placement = await this.placementOf(tx, query);
      const now = this.clock.now();
      const since = new Date(now.getTime() - BOARD_LOOKBACK_HOURS * 3_600_000);
      const rows: BoardRow[] = [];
      let cursor = boardCursor(after);
      while (rows.length <= limit) {
        const batch = await this.repo.boardCandidates(tx, { since, userIds, siteId: query.siteId, placement, after: cursor, limit: limit + 1 });
        for (const row of batch) {
          const { last, closesAt } = await this.days.sessionState(tx, ctx.tenantId, row.userId, row.timezone);
          if (last?.id === row.punchId && hasOpenSession(last, now, closesAt)) {
            rows.push(row);
          }
        }
        if (batch.length <= limit) {
          break;
        }
        const end = batch[batch.length - 1];
        cursor = { siteName: end.siteName ?? '', siteId: end.siteId ?? '', name: end.name, userId: end.userId };
      }
      const page = toKeyedPage(
        rows.map((row) => ({ ...row, id: row.userId })),
        limit,
        (row) => JSON.stringify([row.siteName ?? '', row.siteId ?? '', row.name]),
        boardEntryView,
      );
      return { ...page, asOf: now.toISOString() };
    });
  }

  /** Stored days of the people in scope. An employee's attendance:read covers only themselves. */
  async register(ctx: AuthContext, access: Access, query: RegisterQuery): Promise<Page<RegisterEntry>> {
    checkRange(query.from, query.to);
    const { limit, after } = pageRequest(query);
    const cursor = registerCursor(after);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      if (query.userId) {
        await this.scope.assertUser(tx, access, 'attendance:read', query.userId);
      }
      const users = await this.scope.userWhere(tx, access, 'attendance:read');
      const rows = await this.repo.register(tx, {
        users,
        from: query.from,
        to: query.to,
        siteId: query.siteId,
        placement: await this.placementOf(tx, query),
        userId: query.userId,
        status: query.status,
        after: cursor,
        limit,
      });
      const corrections = await this.repo.approvedCorrections(
        tx,
        rows.slice(0, limit).map((row) => ({ userId: row.user.id, workDate: row.workDate })),
      );
      const summaryOf = (row: RegisterRow): RegularizationSummary => {
        const ofDay = corrections.filter((c) => c.userId === row.user.id && c.workDate.getTime() === row.workDate.getTime());
        return { applied: ofDay.some((c) => c.supersededByRequestId === null), supersededCount: ofDay.filter((c) => c.supersededByRequestId !== null).length };
      };
      return toKeyedPage(rows, limit, (row) => JSON.stringify([fromDateColumn(row.workDate), row.user.name]), (row) => registerEntryView(row, summaryOf(row)));
    });
  }

  /** The placement filter, with a department widened to its sub-departments as scope does. */
  private async placementOf(tx: TenantTransaction, query: PlacementQuery): Promise<PlacementFilter> {
    return { teamId: query.teamId, departmentIds: query.departmentId ? await this.scope.departmentSubtree(tx, query.departmentId) : undefined };
  }

  /** Flagged punches nobody has reviewed, of the people the caller may approve for. Never the caller's own. */
  async flaggedQueue(ctx: AuthContext, access: Access, query: PlacementQuery): Promise<Page<FlaggedPunchView>> {
    const { limit, after } = pageRequest(query);
    const cursor = serverTimeCursor(after);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'attendance:approve');
      const placement = await this.placementOf(tx, query);
      const rows = await this.repo.flaggedQueue(tx, { users, excludeUserId: ctx.userId, siteId: query.siteId, placement, after: cursor, limit });
      return toKeyedPage(rows, limit, (row) => row.serverTime.toISOString(), flaggedPunchView);
    });
  }

  /**
   * A 60-second link to a punch's selfie, for the person themselves, or an approver whose attendance:approve
   * covers them (HR Admin holds it tenant-wide). Never for a peer. Every view is audited, one's own included.
   */
  async selfie(ctx: AuthContext, access: Access, punchId: string, meta: RequestMeta): Promise<{ url: string; expiresAt: string }> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const punch = await this.repo.findReviewTarget(tx, punchId);
      if (!punch) {
        throw new NotFoundError('Punch');
      }
      await this.assertMaySeeSelfie(tx, access, ctx.userId, punch.userId);
      if (!punch.selfieKey) {
        throw new NotFoundError('Selfie');
      }
      if (!this.selfies.available) {
        throw new SelfieStorageUnavailableError();
      }
      await this.checkViewLimit(tx, ctx, 'SELFIE');
      const url = await this.selfies.presignView(punch.selfieKey).catch(() => {
        throw new SelfieStorageUnavailableError();
      });
      const now = this.clock.now();
      const expiresAt = new Date(now.getTime() + SELFIE_VIEW_TTL_SECONDS * 1000).toISOString();
      await this.repo.recordView(tx, { tenantId: ctx.tenantId, viewerId: ctx.userId, kind: 'SELFIE', createdAt: now });
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'punch.selfie_viewed',
        entityType: 'Punch',
        entityId: punch.id,
        after: { userId: punch.userId, expiresAt },
      });
      return { url, expiresAt };
    });
  }

  /** One person's punches on one date with their positions, and the geofences they were judged against. */
  async dayMap(ctx: AuthContext, access: Access, query: { userId: string; workDate: string }, meta: RequestMeta): Promise<DayMapView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'attendance:approve', query.userId);
      await this.checkViewLimit(tx, ctx, 'MAP');
      const punches = await this.repo.mapPunches(tx, query.userId, query.workDate);
      const { siteId, timezone } = await this.punches.daySite(tx, query.userId, query.workDate);
      const fenceIds = punches.flatMap((punch) => (punch.geofenceId ? [punch.geofenceId] : []));
      const fences = await this.repo.mapFences(tx, siteId, fenceIds);
      await this.repo.recordView(tx, { tenantId: ctx.tenantId, viewerId: ctx.userId, kind: 'MAP', createdAt: this.clock.now() });
      if (query.userId !== ctx.userId) {
        await auditAttendanceChange(tx, ctx, meta, {
          action: 'attendance.map_viewed',
          entityType: 'User',
          entityId: query.userId,
          after: { workDate: query.workDate, punchCount: punches.length },
        });
      }
      return { userId: query.userId, workDate: query.workDate, siteId, timezone, punches: punches.map(mapPunchView), geofences: fences.map(mapFenceView) };
    });
  }

  private async assertMaySeeSelfie(tx: TenantTransaction, access: Access, viewerId: string, subjectId: string): Promise<void> {
    if (subjectId === viewerId) {
      await this.scope.assertUser(tx, access, 'attendance:read', subjectId);
      return;
    }
    if (!access.has('attendance:approve')) {
      throw new OutOfScopeError("Only approvers in scope can view another person's selfie.");
    }
    await this.scope.assertUser(tx, access, 'attendance:approve', subjectId);
  }

  /** Under the viewer's lock: refuses the view if the viewer already has the limit in the window. */
  private async checkViewLimit(tx: TenantTransaction, ctx: AuthContext, kind: AttendanceViewKind): Promise<void> {
    await this.repo.lockViewer(tx, ctx.userId, kind);
    const now = this.clock.now().getTime();
    const windowMs = VIEW_WINDOW_MINUTES * 60_000;
    const { count, oldest } = await this.repo.viewsSince(tx, ctx.userId, kind, new Date(now - windowMs));
    if (count >= VIEW_LIMITS[kind]) {
      const retryAfter = Math.ceil(((oldest?.getTime() ?? now) + windowMs - now) / 1000);
      throw new ViewLimitError(kind === 'SELFIE' ? 'selfie' : 'map', VIEW_LIMITS[kind], VIEW_WINDOW_MINUTES, retryAfter);
    }
  }
}

/** from and to are calendar dates; the range is at most MAX_REGISTER_DAYS days, both ends included. */
function checkRange(from: string, to: string): void {
  if (to < from) {
    throw new RequestValidationError([{ field: 'to', messages: ['Must be on or after from.'] }]);
  }
  if (to > addDays(from, MAX_REGISTER_DAYS - 1)) {
    throw new RequestValidationError([{ field: 'to', messages: [`The range can cover at most ${MAX_REGISTER_DAYS} days.`] }]);
  }
}

const invalidCursor = () => new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);

/** The cursor's name part is a JSON array of strings; anything else is not one of ours. */
function cursorParts(after: NameCursor, count: number): string[] {
  let parts: unknown;
  try {
    parts = JSON.parse(after.name);
  } catch {
    throw invalidCursor();
  }
  if (!Array.isArray(parts) || parts.length !== count || !parts.every((part) => typeof part === 'string')) {
    throw invalidCursor();
  }
  return parts;
}

function boardCursor(after: NameCursor | null): BoardCursor | null {
  if (!after) {
    return null;
  }
  const [siteName, siteId, name] = cursorParts(after, 3);
  return { siteName, siteId, name, userId: after.id };
}

function registerCursor(after: NameCursor | null): RegisterCursor | null {
  if (!after) {
    return null;
  }
  const [workDate, name] = cursorParts(after, 2);
  if (!isCalendarDate(workDate)) {
    throw invalidCursor();
  }
  return { workDate: toDateColumn(workDate), name, id: after.id };
}

function serverTimeCursor(after: NameCursor | null): ServerTimeCursor | null {
  if (!after) {
    return null;
  }
  const serverTime = new Date(after.name);
  if (Number.isNaN(serverTime.getTime())) {
    throw invalidCursor();
  }
  return { serverTime, id: after.id };
}

function boardEntryView(row: BoardRow): LiveBoardEntry {
  return {
    userId: row.userId,
    name: row.name,
    employeeCode: row.employeeCode,
    siteId: row.siteId,
    siteName: row.siteName,
    lastPunchAt: row.lastPunchAt.toISOString(),
    flagged: row.status === 'FLAGGED',
  };
}

function registerEntryView(row: RegisterRow, regularization: RegularizationSummary): RegisterEntry {
  return {
    id: row.id,
    user: { id: row.user.id, name: row.user.name, employeeCode: row.user.employeeCode },
    ...storedDayView(row),
    regularization,
  };
}

function flaggedPunchView(row: QueueRow): FlaggedPunchView {
  return {
    id: row.id,
    user: { id: row.user.id, name: row.user.name, employeeCode: row.user.employeeCode },
    type: row.type,
    serverTime: row.serverTime.toISOString(),
    workDate: row.workDate ? fromDateColumn(row.workDate) : null,
    flags: row.flags,
    accuracyM: row.accuracyM,
    distanceM: row.distanceM,
    withinGeofence: row.withinGeofence,
    hasSelfie: row.selfieKey !== null,
    site: row.site ? { id: row.site.id, name: row.site.name } : null,
  };
}

function mapPunchView(punch: MapPunch) {
  const [review] = punch.reviews;
  return {
    id: punch.id,
    type: punch.type,
    occurredAt: punch.occurredAt.toISOString(),
    serverTime: punch.serverTime.toISOString(),
    status: punch.status,
    flags: punch.flags,
    rejectionReason: punch.rejectionReason,
    source: punch.source,
    position: punch.lat !== null && punch.lng !== null ? { lat: Number(punch.lat), lng: Number(punch.lng) } : null,
    accuracyM: punch.accuracyM,
    distanceM: punch.distanceM,
    withinGeofence: punch.withinGeofence,
    geofenceId: punch.geofenceId,
    hasSelfie: punch.selfieKey !== null,
    review: review ? { decision: review.decision, reviewerId: review.reviewerId, reviewedAt: review.createdAt.toISOString() } : null,
  };
}

function mapFenceView(fence: MapFence) {
  return {
    id: fence.id,
    name: fence.name,
    center: { lat: Number(fence.centerLat), lng: Number(fence.centerLng) },
    radiusM: fence.radiusM,
    active: fence.active,
  };
}
