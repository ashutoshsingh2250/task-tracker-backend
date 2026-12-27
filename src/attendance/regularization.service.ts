import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toKeyedPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { addDays, localDate, zonedInstant } from '../common/timezone.js';
import { Prisma, type ApprovalStatus } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { AttendanceDayService } from './attendance-day.service.js';
import { auditAttendanceChange, auditSnapshot } from './attendance-common.js';
import { fromDateColumn } from './attendance-rules.js';
import {
  CorrectionTypeMismatchError,
  DailyRequestLimitError,
  DateCorrectionLimitError,
  NoShiftAssignmentError,
  NotActiveOnDateError,
  RegularizationDateInFutureError,
  RegularizationRequestClosedError,
  RegularizationRequestOpenError,
  RegularizationTimesInvalidError,
  RegularizationWindowClosedError,
  RequesterNotEligibleError,
  SelfApprovalError,
  TooManyOpenRequestsError,
} from './attendance.errors.js';
import { type PunchRecord, type DayRecord, PunchRepository, type ReviewPunch } from './punch.repository.js';
import { type CorrectionTypeValue, correctionTypeFits, MAX_APPROVED_PER_DATE, MAX_OPEN_REQUESTS, MAX_REQUESTS_PER_DAY, proposedTimesProblem, proposedTimesRange, requestDateRefusal } from './regularization-rules.js';
import { type CreatedCursor, type PendingRegularizationRecord, type RegularizationRecord, RegularizationRepository } from './regularization.repository.js';
import { NotificationEventService } from '../notifications/notification-delivery.js';

export interface RegularizationInput {
  workDate: string;
  correctionType: CorrectionTypeValue;
  proposedIn: string;
  proposedOut: string;
  reason: string;
}

export interface RegularizationView {
  id: string;
  userId: string;
  workDate: string;
  correctionType: CorrectionTypeValue;
  proposedIn: string;
  proposedOut: string;
  reason: string;
  status: ApprovalStatus;
  reviewerId: string | null;
  reviewedAt: string | null;
  reviewComment: string | null;
  /** Set on an approved request once a later approved request for the date replaced it. */
  supersededByRequestId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** A stored day as the regularization routes show it. */
export interface StoredDayView {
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
  finalizedAt: string | null;
}

/** A punch as an approver sees it: no position, accuracy, device, or selfie. */
export interface ReviewPunchView {
  id: string;
  type: 'IN' | 'OUT';
  occurredAt: string;
  serverTime: string;
  status: string;
  flags: string[];
  rejectionReason: string | null;
  source: string;
  regularizationRequestId: string | null;
}

export interface PendingRegularizationView extends RegularizationView {
  requester: { id: string; name: string; employeeCode: string | null };
  /** The approved request for the date that approving this one would replace, or null. */
  supersedesRequestId: string | null;
  punches: ReviewPunchView[];
  day: StoredDayView | null;
}

export interface DecisionResult {
  request: RegularizationView;
  day: StoredDayView | null;
}

type Decision = 'APPROVED' | 'REJECTED';

/**
 * Regularization requests (PROJECT_SPEC.md Section 8.3.4; docs/DECISIONS.md, "Regularization requests and
 * approval"). The rules are the pure functions in regularization-rules.ts; this service loads their inputs
 * and makes each transition, with its audit entry and day recompute, in one transaction.
 */
@Injectable()
export class RegularizationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: RegularizationRepository,
    private readonly punches: PunchRepository,
    private readonly days: AttendanceDayService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    private readonly notifications: NotificationEventService,
  ) {}

  /** The limits are counted in the database under the requester's lock, so creating a request does not need Redis. */
  async create(ctx: AuthContext, access: Access, input: RegularizationInput, meta: RequestMeta): Promise<RegularizationView> {
    try {
      const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
        await this.scope.assertUser(tx, access, 'attendance:write', ctx.userId);
        await this.repo.lockRequester(tx, ctx.userId);
        await this.repo.shareRequester(tx, ctx.userId);
        const timezone = await this.checkRequest(tx, ctx, input);
        if (await this.repo.hasOpen(tx, ctx.userId, input.workDate)) {
          throw new RegularizationRequestOpenError();
        }
        if ((await this.repo.countOpen(tx, ctx.userId)) >= MAX_OPEN_REQUESTS) {
          throw new TooManyOpenRequestsError(MAX_OPEN_REQUESTS);
        }
        if ((await this.repo.countApproved(tx, ctx.userId, input.workDate)) >= MAX_APPROVED_PER_DATE) {
          throw new DateCorrectionLimitError(MAX_APPROVED_PER_DATE);
        }
        await this.checkDailyLimit(tx, ctx.userId, timezone);
        const created = await this.repo.create(tx, {
          tenantId: ctx.tenantId,
          userId: ctx.userId,
          workDate: input.workDate,
          correctionType: input.correctionType,
          proposedIn: new Date(input.proposedIn),
          proposedOut: new Date(input.proposedOut),
          reason: input.reason,
          createdAt: this.clock.now(),
        });
        await this.audit(tx, ctx, meta, 'regularization_request.created', null, created);
        await this.days.recomputeIn(tx, ctx.tenantId, ctx.userId, input.workDate);
        const supervisors = await this.scope.usersWithPermissionCoveringUser(tx, 'attendance:approve', ctx.userId);
        const recipients = await tx.user.findMany({ where: { AND: [supervisors, { id: { not: ctx.userId } }, { status: 'ACTIVE' }] }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
        const jobs = await this.notifications.create(tx, { tenantId: ctx.tenantId, recipients: recipients.map((recipient) => ({ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs })), type: 'regularization_pending', payload: { requestId: created.id, workDate: input.workDate }, dedupeKey: `attendance:regularization:${created.id}:pending`, securityOrCompliance: true });
        return { request: created, jobs };
      });
      await this.notifications.dispatchAfterCommit(ctx.tenantId, outcome.jobs);
      return requestView(outcome.request);
    } catch (error) {
      throw openRequestViolation(error) ?? error;
    }
  }

  async listMine(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string; status?: ApprovalStatus }): Promise<Page<RegularizationView>> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'attendance:write', ctx.userId);
      const rows = await this.repo.listMine(tx, ctx.userId, query.status, limit, createdCursor(after));
      return toKeyedPage(rows, limit, (row) => row.createdAt.toISOString(), requestView);
    });
  }

  async cancel(ctx: AuthContext, access: Access, requestId: string, meta: RequestMeta): Promise<DecisionResult> {
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'attendance:write', ctx.userId);
      const current = await this.repo.lockRequest(tx, requestId);
      if (!current || current.userId !== ctx.userId) {
        throw new NotFoundError('Regularization request');
      }
      const cancelled = await this.closePending(tx, current, { status: 'CANCELLED' });
      await this.audit(tx, ctx, meta, 'regularization_request.cancelled', current, cancelled);
      return { request: cancelled, day: await this.recomputeDay(tx, ctx.tenantId, cancelled) };
    });
    return decisionView(outcome);
  }

  async listPending(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }): Promise<Page<PendingRegularizationView>> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'attendance:approve');
      const rows = await this.repo.listPending(tx, users, ctx.userId, limit, createdCursor(after));
      const page = toKeyedPage(rows, limit, (row) => row.createdAt.toISOString(), (row) => row);
      const items: PendingRegularizationView[] = [];
      for (const row of page.items) {
        items.push(await this.pendingView(tx, row));
      }
      return { items, nextCursor: page.nextCursor };
    });
  }

  approve(ctx: AuthContext, access: Access, requestId: string, comment: string | undefined, meta: RequestMeta): Promise<DecisionResult> {
    return this.decide(ctx, access, requestId, 'APPROVED', comment ?? null, meta);
  }

  reject(ctx: AuthContext, access: Access, requestId: string, comment: string, meta: RequestMeta): Promise<DecisionResult> {
    return this.decide(ctx, access, requestId, 'REJECTED', comment, meta);
  }

  /**
   * One decision per request: the row lock and the conditional update let the first approve or reject win,
   * and every later one gets 409. Either way the day is recomputed in the same transaction; approval also
   * adds the punches, supersedes the date's earlier approved request, and re-finalizes a finalized day.
   * Lock order: this request, the date's request in force, the requester's user row, the day.
   */
  private async decide(ctx: AuthContext, access: Access, requestId: string, decision: Decision, comment: string | null, meta: RequestMeta): Promise<DecisionResult> {
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const current = await this.repo.lockRequest(tx, requestId);
      if (!current) {
        throw new NotFoundError('Regularization request');
      }
      await this.scope.assertUser(tx, access, 'attendance:approve', current.userId);
      if (current.userId === ctx.userId) {
        throw new SelfApprovalError();
      }
      let replaces: string | null = null;
      if (decision === 'APPROVED' && current.status === 'PENDING') {
        const workDate = fromDateColumn(current.workDate);
        replaces = await this.repo.lockInForce(tx, current.userId, workDate);
        if ((await this.repo.countApproved(tx, current.userId, workDate)) >= MAX_APPROVED_PER_DATE) {
          throw new DateCorrectionLimitError(MAX_APPROVED_PER_DATE);
        }
        await this.checkStillEligible(tx, ctx.tenantId, current);
        // Before this request becomes APPROVED: at most one approved request per date is in force.
        if (replaces && !(await this.repo.supersede(tx, replaces, current.id))) {
          throw new RegularizationRequestClosedError(current.status);
        }
      }
      const decided = await this.closePending(tx, current, { status: decision, reviewerId: ctx.userId, reviewedAt: this.clock.now(), reviewNote: comment });
      await this.audit(tx, ctx, meta, decision === 'APPROVED' ? 'regularization_request.approved' : 'regularization_request.rejected', current, decided);
      let day: DayRecord | null;
      if (decision === 'REJECTED') {
        day = await this.recomputeDay(tx, ctx.tenantId, decided);
      } else {
        if (replaces) {
          await auditAttendanceChange(tx, ctx, meta, {
            action: 'regularization_request.superseded',
            entityType: 'RegularizationRequest',
            entityId: replaces,
            before: { id: replaces, supersededByRequestId: null },
            after: { id: replaces, supersededByRequestId: decided.id },
          });
        }
        await this.insertPunches(tx, ctx, meta, decided);
        day = await this.days.applyRegularization(tx, ctx.tenantId, decided.userId, fromDateColumn(decided.workDate), decided.id);
      }
      const recipient = await tx.user.findFirst({ where: { id: decided.userId, status: 'ACTIVE' }, select: { id: true, email: true, locale: true, notificationPrefs: true } });
      const jobs = recipient ? await this.notifications.create(tx, { tenantId: ctx.tenantId, recipients: [{ userId: recipient.id, email: recipient.email, locale: recipient.locale, notificationPrefs: recipient.notificationPrefs }], type: 'regularization_decided', payload: { requestId: decided.id, workDate: fromDateColumn(decided.workDate), decision }, dedupeKey: `attendance:regularization:${decided.id}:decision`, securityOrCompliance: true }) : [];
      return { request: decided, day, jobs };
    });
    await this.notifications.dispatchAfterCommit(ctx.tenantId, outcome.jobs);
    return decisionView(outcome);
  }

  /** The requester's active period and shift assignment may have changed since the request; both must still hold. */
  private async checkStillEligible(tx: TenantTransaction, tenantId: string, request: RegularizationRecord): Promise<void> {
    const workDate = fromDateColumn(request.workDate);
    await this.repo.shareRequester(tx, request.userId);
    if (!(await this.punches.shiftsBetween(tx, request.userId, workDate, workDate)).get(workDate)) {
      throw new RequesterNotEligibleError('no-shift-assignment');
    }
    if (!(await this.days.evaluate(tx, tenantId, request.userId, workDate)).active) {
      throw new RequesterNotEligibleError('not-active-on-date');
    }
  }

  /** Creating a request counts against the user's local day, in the same timezone as the date rules. */
  private async checkDailyLimit(tx: TenantTransaction, userId: string, timezone: string): Promise<void> {
    const now = this.clock.now();
    const today = localDate(now, timezone);
    if ((await this.repo.countCreatedSince(tx, userId, zonedInstant(today, 0, timezone))) >= MAX_REQUESTS_PER_DAY) {
      const tomorrow = zonedInstant(addDays(today, 1), 0, timezone);
      throw new DailyRequestLimitError(MAX_REQUESTS_PER_DAY, Math.ceil((tomorrow.getTime() - now.getTime()) / 1000));
    }
  }

  /** The date, assignment, active-period, time, and correction-type rules, in that order. Returns the site timezone. */
  private async checkRequest(tx: TenantTransaction, ctx: AuthContext, input: RegularizationInput): Promise<string> {
    const day = await this.days.evaluate(tx, ctx.tenantId, ctx.userId, input.workDate);
    const now = this.clock.now();
    const refusal = requestDateRefusal(input.workDate, localDate(now, day.timezone), day.policy.regularizationWindowDays);
    if (refusal === 'future') {
      throw new RegularizationDateInFutureError();
    }
    if (refusal === 'window-closed') {
      throw new RegularizationWindowClosedError(day.policy.regularizationWindowDays);
    }
    const assignment = (await this.punches.shiftsBetween(tx, ctx.userId, input.workDate, input.workDate)).get(input.workDate);
    if (!assignment) {
      throw new NoShiftAssignmentError();
    }
    if (!day.active) {
      throw new NotActiveOnDateError();
    }
    const range = proposedTimesRange(input.workDate, day.timezone, day.shift ?? assignment, new Date(input.proposedIn));
    const problem = proposedTimesProblem(new Date(input.proposedIn), new Date(input.proposedOut), now, range);
    if (problem) {
      throw new RegularizationTimesInvalidError(problem);
    }
    if (input.correctionType !== 'WRONG_TIMES' && (await this.repo.inForce(tx, ctx.userId, input.workDate))) {
      throw new CorrectionTypeMismatchError(input.correctionType, true);
    }
    if (!correctionTypeFits(input.correctionType, day.punches)) {
      throw new CorrectionTypeMismatchError(input.correctionType);
    }
    return day.timezone;
  }

  private async closePending(
    tx: TenantTransaction,
    current: RegularizationRecord,
    data: { status: Exclude<ApprovalStatus, 'PENDING'>; reviewerId?: string; reviewedAt?: Date; reviewNote?: string | null },
  ): Promise<RegularizationRecord> {
    if (current.status !== 'PENDING') {
      throw new RegularizationRequestClosedError(current.status);
    }
    const closed = await this.repo.closePending(tx, current.id, data);
    if (!closed) {
      throw new RegularizationRequestClosedError(current.status);
    }
    return closed;
  }

  /** The approved IN and OUT, each audited like any punch, without a position. */
  private async insertPunches(tx: TenantTransaction, ctx: AuthContext, meta: RequestMeta, request: RegularizationRecord): Promise<void> {
    const workDate = fromDateColumn(request.workDate);
    const { siteId } = await this.punches.daySite(tx, request.userId, workDate);
    const serverTime = this.clock.now();
    for (const [type, occurredAt] of [
      ['IN', request.proposedIn],
      ['OUT', request.proposedOut],
    ] as const) {
      const punch = await this.punches.insertRegularizationPunch(tx, {
        tenantId: ctx.tenantId,
        userId: request.userId,
        type,
        serverTime,
        occurredAt,
        siteId,
        workDate,
        regularizationRequestId: request.id,
      });
      await auditAttendanceChange(tx, ctx, meta, { action: 'punch.created', entityType: 'Punch', entityId: punch.id, after: regularizationPunchAuditView(punch) });
    }
  }

  /** After a cancel or reject the day is no longer pending; a finalized day stays as it is. Returns the stored day. */
  private async recomputeDay(tx: TenantTransaction, tenantId: string, request: RegularizationRecord): Promise<DayRecord | null> {
    const workDate = fromDateColumn(request.workDate);
    await this.days.recomputeIn(tx, tenantId, request.userId, workDate);
    return this.punches.findDay(tx, request.userId, workDate);
  }

  private async pendingView(tx: TenantTransaction, row: PendingRegularizationRecord): Promise<PendingRegularizationView> {
    const workDate = fromDateColumn(row.workDate);
    const punches = await this.punches.reviewPunches(tx, row.userId, workDate);
    const day = await this.punches.findDay(tx, row.userId, workDate);
    return {
      ...requestView(row),
      requester: { id: row.user.id, name: row.user.name, employeeCode: row.user.employeeCode },
      supersedesRequestId: await this.repo.inForce(tx, row.userId, workDate),
      punches: punches.map(reviewPunchView),
      day: day ? storedDayView(day) : null,
    };
  }

  private audit(
    tx: TenantTransaction,
    ctx: AuthContext,
    meta: RequestMeta,
    action: string,
    before: RegularizationRecord | null,
    after: RegularizationRecord,
  ): Promise<void> {
    return auditAttendanceChange(tx, ctx, meta, {
      action,
      entityType: 'RegularizationRequest',
      entityId: after.id,
      before: before ? auditSnapshot(requestAuditView(before)) : undefined,
      after: auditSnapshot(requestAuditView(after)),
    });
  }
}

/**
 * A request in an audit row: the reason and the comment are free text that may hold personal data, and audit
 * rows are append-only, so only their lengths are kept (docs/DECISIONS.md, "Regularization requests and approval").
 */
function requestAuditView(request: RegularizationRecord) {
  return {
    id: request.id,
    userId: request.userId,
    workDate: fromDateColumn(request.workDate),
    correctionType: request.correctionType,
    proposedIn: request.proposedIn.toISOString(),
    proposedOut: request.proposedOut.toISOString(),
    status: request.status,
    reviewerId: request.reviewerId,
    reviewedAt: request.reviewedAt?.toISOString() ?? null,
    supersededByRequestId: request.supersededByRequestId,
    reasonLength: request.reason.length,
    reviewCommentLength: request.reviewNote?.length ?? null,
  };
}

function decisionView(outcome: { request: RegularizationRecord; day: DayRecord | null }): DecisionResult {
  return { request: requestView(outcome.request), day: outcome.day ? storedDayView(outcome.day) : null };
}

function createdCursor(after: { name: string; id: string } | null): CreatedCursor | null {
  if (!after) {
    return null;
  }
  const createdAt = new Date(after.name);
  if (Number.isNaN(createdAt.getTime())) {
    throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
  }
  return { createdAt, id: after.id };
}

/** A second open request for the date that got past hasOpen: the partial unique index stops it. */
function openRequestViolation(error: unknown): RegularizationRequestOpenError | null {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002' ? new RegularizationRequestOpenError() : null;
}

export function requestView(request: RegularizationRecord): RegularizationView {
  return {
    id: request.id,
    userId: request.userId,
    workDate: fromDateColumn(request.workDate),
    correctionType: request.correctionType,
    proposedIn: request.proposedIn.toISOString(),
    proposedOut: request.proposedOut.toISOString(),
    reason: request.reason,
    status: request.status,
    reviewerId: request.reviewerId,
    reviewedAt: request.reviewedAt?.toISOString() ?? null,
    reviewComment: request.reviewNote,
    supersededByRequestId: request.supersededByRequestId,
    createdAt: request.createdAt.toISOString(),
    updatedAt: request.updatedAt.toISOString(),
  };
}

export function storedDayView(
  day: Pick<
    DayRecord,
    'workDate' | 'status' | 'firstIn' | 'lastOut' | 'workedMinutes' | 'lateMinutes' | 'earlyOutMinutes' | 'overtimeMinutes' | 'breakMinutes' | 'reviewFlags' | 'finalizedAt'
  >,
): StoredDayView {
  return {
    workDate: fromDateColumn(day.workDate),
    status: day.status,
    firstIn: day.firstIn?.toISOString() ?? null,
    lastOut: day.lastOut?.toISOString() ?? null,
    workedMinutes: day.workedMinutes,
    lateMinutes: day.lateMinutes,
    earlyOutMinutes: day.earlyOutMinutes,
    overtimeMinutes: day.overtimeMinutes,
    breakMinutes: day.breakMinutes,
    reviewFlags: day.reviewFlags,
    finalizedAt: day.finalizedAt?.toISOString() ?? null,
  };
}

function reviewPunchView(punch: ReviewPunch): ReviewPunchView {
  return {
    id: punch.id,
    type: punch.type,
    occurredAt: punch.occurredAt.toISOString(),
    serverTime: punch.serverTime.toISOString(),
    status: punch.status,
    flags: punch.flags,
    rejectionReason: punch.rejectionReason,
    source: punch.source,
    regularizationRequestId: punch.regularizationRequestId,
  };
}

function regularizationPunchAuditView(punch: PunchRecord) {
  return {
    type: punch.type,
    serverTime: punch.serverTime.toISOString(),
    occurredAt: punch.occurredAt.toISOString(),
    status: punch.status,
    source: punch.source,
    siteId: punch.siteId,
    workDate: punch.workDate ? fromDateColumn(punch.workDate) : null,
    regularizationRequestId: punch.regularizationRequestId,
  };
}
