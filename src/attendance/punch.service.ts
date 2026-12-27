import { Inject, Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { addDays, localDate } from '../common/timezone.js';
import { evaluatePunch, hasOpenSession, type PunchDecision, type RefusalCode } from '../geo/punch-evaluation.js';
import { invalidField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { ScopeService } from '../rbac/scope.service.js';
import { type ShiftTiming, workDateForCheckIn } from './attendance-day.js';
import { type DayEvaluation, AttendanceDayService, RecomputeDispatcher } from './attendance-day.service.js';
import { AttendancePolicyService } from './attendance-policy.service.js';
import { formatLocalTime, fromDateColumn, workingDaysFor } from './attendance-rules.js';
import { auditAttendanceChange } from './attendance-common.js';
import {
  AlreadyCheckedInError,
  ConsentRequiredError,
  NotCheckedInError,
  SelfieRequiredError,
  SelfieStorageUnavailableError,
} from './attendance.errors.js';
import { AttendanceRepository } from './attendance.repository.js';
import { type PunchRecord, PunchRepository, punchWorkDate } from './punch.repository.js';
import { isSelfieKeyOf, SELFIE_CONTENT_TYPE, SELFIE_MAX_BYTES, SELFIE_UPLOAD_TTL_SECONDS, selfieKeyPrefix, SelfieStorage } from './selfie-storage.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

export interface PunchInput {
  type: 'IN' | 'OUT';
  lat: number;
  lng: number;
  accuracyM: number;
  clientTime: string;
  idempotencyKey: string;
  deviceId?: string;
  selfieKey?: string;
  /** Set when the punch arrives via the offline sync endpoint; it stores the OFFLINE_SYNC flag. */
  offlineSync?: boolean;
  /** The device that captured an offline-synced punch. Recorded as untrusted evidence in the audit. */
  device?: { deviceId: string; sequence: number; signature: string };
}

export interface PunchView {
  id: string;
  type: 'IN' | 'OUT';
  serverTime: string;
  clientTime: string | null;
  position: { lat: number; lng: number };
  accuracyM: number | null;
  status: 'ACCEPTED' | 'FLAGGED' | 'REJECTED';
  flags: string[];
  rejectionReason: string | null;
  geofenceId: string | null;
  withinGeofence: boolean;
  distanceM: number | null;
  siteId: string | null;
  workDate: string | null;
  selfieKey: string | null;
  source: string;
}

export interface DayView {
  workDate: string;
  status: string;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyOutMinutes: number;
  overtimeMinutes: number;
  breakMinutes: number;
  reviewFlags: string[];
  shift: {
    shiftId: string;
    flexWindowMinutes: number | null;
    halfDayPercent: number;
    startTime: string;
    endTime: string;
    breakMinutes: number;
    graceMinutes: number;
    overtimeThresholdMinutes: number;
    workingDays: string[];
  } | null;
}

export interface PunchResult {
  punch: PunchView;
  day: DayView;
  punchSession: { open: boolean; startedAt: string | null };
  replayed: boolean;
}

/** How many recent device punches the travel and static-location checks read. */
const RECENT_PUNCHES = 4;

const REFUSALS: Record<RefusalCode, () => Error> = {
  'already-checked-in': () => new AlreadyCheckedInError(),
  'not-checked-in': () => new NotCheckedInError(),
  'selfie-required': () => new SelfieRequiredError(),
};

/**
 * The punch endpoint (PROJECT_SPEC.md Section 8.3.2). Evaluation is the pure evaluatePunch; this service
 * loads its inputs under the user's row lock, saves the punch with its audit row in one transaction, and
 * queues the day's recompute after the commit.
 */
@Injectable()
export class PunchService {
  private readonly logger = new Logger(PunchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: PunchRepository,
    private readonly attendance: AttendanceRepository,
    private readonly policies: AttendancePolicyService,
    private readonly days: AttendanceDayService,
    private readonly scope: ScopeService,
    private readonly recompute: RecomputeDispatcher,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
    @Inject(SelfieStorage) private readonly selfies: SelfieStorage,
  ) {}

  /** A presigned upload for the caller's next selfie. The key is under the caller's own prefix. */
  async createSelfieUpload(ctx: AuthContext) {
    if (!this.selfies.available) {
      throw new SelfieStorageUnavailableError();
    }
    const key = `${selfieKeyPrefix(ctx.tenantId, ctx.userId)}${randomUUID()}.jpg`;
    const uploadUrl = await this.selfies.presignUpload(key).catch(() => {
      throw new SelfieStorageUnavailableError();
    });
    return {
      key,
      uploadUrl,
      method: 'PUT' as const,
      headers: { 'Content-Type': SELFIE_CONTENT_TYPE },
      maxBytes: SELFIE_MAX_BYTES,
      expiresAt: new Date(this.clock.now().getTime() + SELFIE_UPLOAD_TTL_SECONDS * 1000).toISOString(),
    };
  }

  async punch(ctx: AuthContext, access: Access, input: PunchInput, meta: RequestMeta): Promise<PunchResult> {
    if (input.selfieKey) {
      await this.checkSelfie(ctx, input.selfieKey);
    }
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'attendance:write', ctx.userId);
      const actor = await this.repo.lockActor(tx, ctx.userId);
      if (!actor) {
        throw new Error('Punching user not found');
      }
      if (!actor.consentAt) {
        throw new ConsentRequiredError();
      }
      const serverTime = this.clock.now();
      const site = actor.siteId ? await this.attendance.findSite(tx, actor.siteId, 'share') : null;
      const policy = site
        ? await this.policies.effectivePolicyForSite(tx, ctx.tenantId, site)
        : await this.policies.effectivePolicyForTenant(tx, ctx.tenantId);
      const timezone = site?.timezone ?? actor.tenantTimezone;
      const existingByKey = await this.repo.findByKey(tx, ctx.userId, input.idempotencyKey);
      const { last: lastCounted, closesAt: openSessionClosesAt } = await this.days.sessionState(tx, ctx.tenantId, ctx.userId, timezone);
      const recent = await this.repo.recentDevicePunches(tx, ctx.userId, RECENT_PUNCHES);
      const fences = site ? await this.repo.activeFences(tx, site.id) : [];

      const decision: PunchDecision = evaluatePunch({
        type: input.type,
        serverTime,
        clientTime: new Date(input.clientTime),
        position: { lat: input.lat, lng: input.lng },
        accuracyM: input.accuracyM,
        hasSelfie: Boolean(input.selfieKey),
        existingByKey,
        lastCounted,
        openSessionClosesAt,
        lastPlaced: lastCounted ? placed(lastCounted) : null,
        recentPositions: recent.map(placed),
        fences: fences.map((fence) => ({ id: fence.id, lat: Number(fence.centerLat), lng: Number(fence.centerLng), radiusM: fence.radiusM })),
        // A queued punch is scored without a clock-skew flag: its clientTime is the capture time, not the send time.
        skipClockSkew: input.offlineSync,
        policy,
      });

      if (decision.kind === 'refuse') {
        throw REFUSALS[decision.code]();
      }
      if (decision.kind === 'replay') {
        const punch = (await this.repo.findPunch(tx, decision.punchId))!;
        const open = hasOpenSession(lastCounted, serverTime, openSessionClosesAt);
        return { punch, day: await this.dayFor(tx, ctx.tenantId, ctx.userId, punch), punchSession: { open, startedAt: open ? lastCounted!.serverTime.toISOString() : null }, replayed: true, jobs: [] as import('../notifications/notification-delivery.js').DeliveryJob[] };
      }

      if (input.selfieKey && (await this.repo.selfieUsed(tx, input.selfieKey))) {
        throw invalidField('selfieKey', 'This selfie was used for another punch. Take a new one.');
      }
      // An offline-synced punch's day follows its capture time, not the receive time; ordinary punches follow serverTime.
      const workDateAnchor = input.offlineSync ? new Date(input.clientTime) : serverTime;
      const workDate =
        input.type === 'OUT' && lastCounted
          ? punchWorkDate(lastCounted, timezone)
          : await this.checkInWorkDate(tx, ctx.userId, workDateAnchor, timezone);
      const punch = await this.repo.insertPunch(tx, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        type: input.type,
        serverTime,
        clientTime: new Date(input.clientTime),
        lat: input.lat,
        lng: input.lng,
        accuracyM: input.accuracyM,
        geofenceId: decision.geofenceId,
        withinGeofence: decision.withinGeofence,
        distanceM: decision.distanceM === null ? null : Math.round(decision.distanceM * 10) / 10,
        deviceId: input.deviceId ?? null,
        ip: meta.ip ?? null,
        userAgent: meta.userAgent ?? null,
        status: input.offlineSync && decision.status === 'ACCEPTED' ? 'FLAGGED' : decision.status,
        // An offline-synced punch carries the OFFLINE_SYNC flag so reviewers can see it came from the queue.
        // A punch that would have been ACCEPTED is therefore promoted to FLAGGED; a REJECTED one stays REJECTED.
        flags: input.offlineSync ? [...decision.flags, 'OFFLINE_SYNC' as const] : decision.flags,
        rejectionReason: decision.rejection,
        idempotencyKey: input.idempotencyKey,
        selfieKey: input.selfieKey ?? null,
        siteId: site?.id ?? null,
        workDate,
      });
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'punch.created',
        entityType: 'Punch',
        entityId: punch.id,
        after: {
          ...punchAuditView(punch),
          // The device that captured an offline-synced punch, as untrusted evidence for review.
          device: input.offlineSync ? (input.device ?? null) : undefined,
          evaluation: decision.steps.filter((step) => step.outcome !== 'pass').map((step) => ({ step: step.step, outcome: step.outcome, reason: step.reason })),
        },
      });
      let jobs: import('../notifications/notification-delivery.js').DeliveryJob[] = [];
      if (punch.status === 'FLAGGED') {
        const approvers = await this.scope.usersWithPermissionCoveringUser(tx, 'attendance:approve', ctx.userId);
        const recipients = await tx.user.findMany({ where: { AND: [approvers, { id: { not: ctx.userId } }, { status: 'ACTIVE' }] }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
        jobs = await this.notifications.create(tx, { tenantId: ctx.tenantId, recipients: recipients.map((recipient) => ({ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs })), type: 'attendance_flagged', payload: { punchId: punch.id, workDate }, dedupeKey: `attendance:punch:${punch.id}:flagged` });
      }
      const currentSession = await this.days.sessionState(tx, ctx.tenantId, ctx.userId, timezone);
      const open = hasOpenSession(currentSession.last, serverTime, currentSession.closesAt);
      return { punch, day: await this.dayFor(tx, ctx.tenantId, ctx.userId, punch), punchSession: { open, startedAt: open ? currentSession.last!.serverTime.toISOString() : null }, replayed: false, jobs };
    });

    await this.notifications.dispatchAfterCommit(ctx.tenantId, outcome.jobs);
    if (!outcome.replayed && outcome.punch.status !== 'REJECTED' && outcome.punch.workDate) {
      const job = { tenantId: ctx.tenantId, userId: ctx.userId, workDate: fromDateColumn(outcome.punch.workDate) };
      await this.recompute.dispatch(job).catch((error: unknown) => {
        // The punch stands. The worker's sweep recomputes the day once Redis is back.
        this.logger.warn(`Could not queue the attendance recompute for punch ${outcome.punch.id}: ${(error as Error).message}`);
      });
    }
    return { punch: punchView(outcome.punch), day: dayView(outcome.day), punchSession: outcome.punchSession, replayed: outcome.replayed };
  }

  /** The selfie must be the caller's own upload, already in storage, a JPEG, and within the size limit. */
  private async checkSelfie(ctx: AuthContext, key: string): Promise<void> {
    if (!isSelfieKeyOf(key, ctx.tenantId, ctx.userId)) {
      throw invalidField('selfieKey', 'Use a key from POST /attendance/selfie-uploads.');
    }
    if (!this.selfies.available) {
      throw new SelfieStorageUnavailableError();
    }
    const object = await this.selfies.head(key).catch(() => {
      throw new SelfieStorageUnavailableError();
    });
    if (!object) {
      throw invalidField('selfieKey', 'Upload the selfie first.');
    }
    if (object.size === 0 || object.size > SELFIE_MAX_BYTES || object.contentType !== SELFIE_CONTENT_TYPE) {
      throw invalidField('selfieKey', `Upload a JPEG of at most ${SELFIE_MAX_BYTES / (1024 * 1024)} MB.`);
    }
  }

  private async checkInWorkDate(tx: TenantTransaction, userId: string, at: Date, timezone: string): Promise<string> {
    const today = localDate(at, timezone);
    const shifts = await this.repo.shiftsBetween(tx, userId, addDays(today, -1), today);
    return workDateForCheckIn(at, timezone, (date) => shifts.get(date) ?? null);
  }

  private dayFor(tx: TenantTransaction, tenantId: string, userId: string, punch: PunchRecord): Promise<DayEvaluation> {
    return this.days.evaluate(tx, tenantId, userId, punchWorkDate(punch, 'UTC'));
  }
}

/** A device punch's position. Only regularization punches have none (punches_source_check), and they never get here. */
function devicePosition(punch: PunchRecord): { lat: number; lng: number } {
  if (punch.lat === null || punch.lng === null) {
    throw new Error(`Punch ${punch.id} has no position`);
  }
  return { lat: Number(punch.lat), lng: Number(punch.lng) };
}

function placed(punch: PunchRecord) {
  return { ...devicePosition(punch), accuracyM: punch.accuracyM, serverTime: punch.serverTime };
}

export function punchView(punch: PunchRecord): PunchView {
  return {
    id: punch.id,
    type: punch.type,
    serverTime: punch.serverTime.toISOString(),
    clientTime: punch.clientTime?.toISOString() ?? null,
    position: devicePosition(punch),
    accuracyM: punch.accuracyM,
    status: punch.status,
    flags: punch.flags,
    rejectionReason: punch.rejectionReason,
    geofenceId: punch.geofenceId,
    withinGeofence: punch.withinGeofence ?? false,
    distanceM: punch.distanceM,
    siteId: punch.siteId,
    workDate: punch.workDate ? fromDateColumn(punch.workDate) : null,
    selfieKey: punch.selfieKey,
    source: punch.source,
  };
}

/** No coordinates: audit rows are kept forever, and coordinates are deleted on the retention schedule (Section 8.3.6). */
function punchAuditView(punch: PunchRecord) {
  return {
    type: punch.type,
    serverTime: punch.serverTime.toISOString(),
    status: punch.status,
    flags: punch.flags,
    rejectionReason: punch.rejectionReason,
    geofenceId: punch.geofenceId,
    withinGeofence: punch.withinGeofence,
    siteId: punch.siteId,
    workDate: punch.workDate ? fromDateColumn(punch.workDate) : null,
    selfie: punch.selfieKey !== null,
  };
}

function shiftTimingView(shift: ShiftTiming): NonNullable<DayView['shift']> {
  return {
    shiftId: shift.shiftId,
    flexWindowMinutes: shift.flexWindowMinutes ?? null,
    halfDayPercent: shift.halfDayPercent ?? 50,
    startTime: formatLocalTime(shift.startMinute),
    endTime: formatLocalTime(shift.endMinute),
    breakMinutes: shift.breakMinutes,
    graceMinutes: shift.graceMinutes,
    overtimeThresholdMinutes: shift.overtimeThresholdMinutes,
    workingDays: workingDaysFor(shift.weeklyOff),
  };
}

export function dayView(day: DayEvaluation): DayView {
  return {
    workDate: day.workDate,
    status: day.result.status,
    firstIn: day.result.firstIn?.toISOString() ?? null,
    lastOut: day.result.lastOut?.toISOString() ?? null,
    workedMinutes: day.result.workedMinutes,
    lateMinutes: day.result.lateMinutes,
    earlyOutMinutes: day.result.earlyOutMinutes,
    overtimeMinutes: day.result.overtimeMinutes,
    breakMinutes: day.result.breakMinutes,
    reviewFlags: day.result.reviewFlags,
    shift: day.shift ? shiftTimingView(day.shift) : null,
  };
}
