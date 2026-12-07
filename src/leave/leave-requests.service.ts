import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type NameCursor, type Page, pageRequest, toKeyedPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { localDate } from '../common/timezone.js';
import { RecomputeRequests } from '../attendance/recompute-requests.service.js';
import { fromDateColumn } from '../attendance/attendance-rules.js';
import type { ApprovalStatus, DayPart, LeaveApprovalStage } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { LeaveBalanceService } from './leave-balance.service.js';
import {
  LeaveBalanceInsufficientError,
  LeaveDateInvalidError,
  LeaveHolidayConflictError,
  LeaveOpenOverlapError,
  LeaveOverlapError,
  LeaveRangeInvalidError,
  LeaveRequestClosedError,
  LeaveSelfApprovalError,
  LeaveTypeInactiveError,
  LeaveWrongStageError,
} from './leave.errors.js';
import { eachDate, joinDateOf, rangeDays, rangeDaysByYear, type ActivePeriod, type YearPart, withinActivePeriods } from './leave-rules.js';
import { type CreatedCursor, type LeaveRequestRecord, LeaveRepository } from './leave.repository.js';
import { type LeaveRequestStatus } from './leave.dto.js';

export interface LeaveRequestInput {
  leaveTypeId: string;
  startDate: string;
  endDate?: string;
  startDayPart?: DayPart;
  endDayPart?: DayPart;
  reason?: string;
}

export interface LeaveDecisionInput {
  note?: string;
}

export interface LeaveRequestView {
  id: string;
  userId: string;
  leaveType: { code: string; name: string; active: boolean } | null;
  startDate: string;
  endDate: string;
  startDayPart: DayPart;
  endDayPart: DayPart;
  days: number;
  reason: string | null;
  status: ApprovalStatus;
  stage: LeaveApprovalStage;
  decidedById: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PendingLeaveRequestView {
  request: LeaveRequestView;
  requester: { id: string; name: string; employeeCode: string | null; managerId: string | null };
}

export interface LeaveDecisionResult {
  request: LeaveRequestView;
}

/**
 * Leave requests (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). The requester creates
 * and cancels under leave:read on their own data. The chain runs under leave:approve: the manager stage is
 * decided by anyone who reaches the requester (never the requester), and when the type requires HR that
 * approval advances the request to the HR stage, where only HR or the tenant admin finishes it. Nobody
 * decides their own request. A final approval reserves the days against the balance and, in the same
 * transaction, asks the worker to recompute the attendance days the leave covers; a day becomes LEAVE only
 * while a full day of approved leave covers it (a half day is not a full-leave day).
 */
@Injectable()
export class LeaveRequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeaveRepository,
    private readonly balances: LeaveBalanceService,
    private readonly recompute: RecomputeRequests,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates the caller's request. The range starts today or later, sits inside an active period, and the
   * days fit the balance left after the requester's open requests reserve theirs.
   */
  async create(ctx: AuthContext, access: Access, input: LeaveRequestInput, meta: RequestMeta): Promise<LeaveRequestView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const placement = await this.scope.assertUser(tx, access, 'leave:read', ctx.userId);
      const type = await this.repo.findType(tx, input.leaveTypeId);
      if (!type) {
        throw new NotFoundError('Leave type');
      }
      if (!type.active) {
        throw new LeaveTypeInactiveError();
      }
      const startDate = input.startDate;
      const endDate = input.endDate ?? startDate;
      const startDayPart = input.startDayPart ?? 'FULL';
      const endDayPart = input.endDayPart ?? 'FULL';
      if (endDate < startDate) {
        throw new LeaveRangeInvalidError('The last day must not be before the first.');
      }
      if (!type.allowHalfDay && (startDayPart !== 'FULL' || endDayPart !== 'FULL')) {
        throw new LeaveRangeInvalidError('Half-day leave is not allowed for this leave type.');
      }
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      const periods: ActivePeriod[] = (await this.repo.activePeriods(tx, ctx.userId)).map((period) => ({
        startedOn: localDate(period.startedAt, timezone),
        endedOn: period.endedAt ? localDate(period.endedAt, timezone) : null,
      }));
      const join = joinDateOf(periods);
      const today = localDate(this.clock.now(), timezone);
      if (join === null || startDate < today || !withinActivePeriods({ startDate, endDate }, periods)) {
        throw new LeaveDateInvalidError(
          join === null ? 'You have no active period.' : startDate < today ? 'Leave can only start today or later.' : 'Pick dates inside your active period.',
        );
      }
      // Under the requester's lock, two open requests of the user cannot take the same dates.
      await this.repo.lockRequester(tx, ctx.userId);
      if (await this.repo.hasOpenOverlap(tx, ctx.userId, startDate, endDate)) {
        throw new LeaveOpenOverlapError();
      }
      // The lazily accrued credit of the years the range touches counts before the balance check.
      const requested = rangeDaysByYear(startDate, endDate, startDayPart, endDayPart);
      for (const part of requested) {
        await this.balances.accrue(tx, ctx.tenantId, ctx.userId, type.id, part.year, today, type.accrual, type.accrualDays.toNumber(), join);
      }
      await this.assertBalance(tx, ctx.userId, type.id, requested);
      const created = await this.repo.createRequest(tx, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        leaveTypeId: type.id,
        startDate,
        endDate,
        startDayPart,
        endDayPart,
        days: rangeDays(startDate, endDate, startDayPart, endDayPart),
        reason: input.reason ?? null,
        createdAt: this.clock.now(),
      });
      await this.audit(tx, ctx, meta, 'leave_request.created', undefined, created, type.code);
      return this.view(created, type);
    });
  }

  /** The caller's own requests, newest first, optionally filtered by status. */
  async listMine(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string; status?: LeaveRequestStatus }): Promise<Page<LeaveRequestView>> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'leave:read', ctx.userId);
      const rows = await this.repo.listMine(tx, ctx.userId, query.status, limit, createdCursor(after));
      return toKeyedPage(rows, limit, (row) => row.createdAt.toISOString(), (row) => this.view(row, row.leaveType));
    });
  }

  /** A request in this tenant, reachable by the caller: the owner, or an approver who reaches the requester. */
  async get(ctx: AuthContext, access: Access, requestId: string): Promise<LeaveRequestView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const record = await this.repo.findRequest(tx, requestId);
      if (!record) {
        throw new NotFoundError('Leave request');
      }
      if (record.userId === ctx.userId) {
        await this.scope.assertUser(tx, access, 'leave:read', ctx.userId);
      } else {
        await this.scope.assertUser(tx, access, 'leave:approve', record.userId);
      }
      const type = await this.repo.findType(tx, record.leaveTypeId);
      return this.view(record, type);
    });
  }

  /** The pending requests of the users the caller can approve, oldest first, the caller's own excluded. */
  async listPending(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }): Promise<Page<PendingLeaveRequestView>> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'leave:approve');
      const rows = await this.repo.listPending(tx, users, ctx.userId, limit, createdCursor(after));
      return toKeyedPage(rows, limit, (row) => row.createdAt.toISOString(), (row) => ({
        request: this.view(row, row.leaveType),
        requester: { id: row.user.id, name: row.user.name, employeeCode: row.user.employeeCode, managerId: row.user.managerId },
      }));
    });
  }

  /** The requester's own action: cancels a still-pending request. No days were reserved, so only the days recompute. */
  async cancel(ctx: AuthContext, access: Access, requestId: string, input: LeaveDecisionInput, meta: RequestMeta): Promise<LeaveDecisionResult> {
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const current = await this.repo.lockRequest(tx, requestId);
      if (!current || current.userId !== ctx.userId) {
        throw new NotFoundError('Leave request');
      }
      if (current.status !== 'PENDING') {
        throw new LeaveRequestClosedError(current.status);
      }
      await this.scope.assertUser(tx, access, 'leave:read', ctx.userId);
      const type = await this.repo.findType(tx, current.leaveTypeId);
      const closed = await this.repo.closePending(tx, current.id, {
        status: 'CANCELLED',
        decidedById: ctx.userId,
        decidedAt: this.clock.now(),
        decisionNote: input.note ?? null,
      });
      if (!closed) {
        throw new LeaveRequestClosedError(current.status);
      }
      await this.audit(tx, ctx, meta, 'leave_request.cancelled', current, closed, type?.code ?? null);
      const requeued = await this.recompute.recomputeRange(tx, ctx.tenantId, current.userId, fromDateColumn(current.startDate), fromDateColumn(current.endDate), 'leave.cancelled');
      return { request: this.view(closed, type), requeued };
    });
    if (outcome.requeued) {
      await this.recompute.nudge(ctx.tenantId);
    }
    return { request: outcome.request };
  }

  /** The manager-stage or final approval, depending on the stage and the type's chain. */
  approve(ctx: AuthContext, access: Access, requestId: string, input: LeaveDecisionInput, meta: RequestMeta): Promise<LeaveDecisionResult> {
    return this.decide(ctx, access, requestId, 'APPROVED', input.note ?? null, meta);
  }

  /** The manager-stage or final rejection, depending on the stage. */
  reject(ctx: AuthContext, access: Access, requestId: string, input: LeaveDecisionInput, meta: RequestMeta): Promise<LeaveDecisionResult> {
    return this.decide(ctx, access, requestId, 'REJECTED', input.note ?? null, meta);
  }

  /**
   * One decision per request. At the manager stage anyone who reaches the requester decides; for a type
   * that requires HR, that approval advances the request to the HR stage, where only HR or the tenant
   * admin finishes it. A final approval re-checks the overlaps and holidays, reserves the days against
   * the balance, and asks the worker to recompute the covered attendance days. The row lock and the
   * conditional update let the first decider win; a concurrent one gets a closed request.
   */
  private async decide(ctx: AuthContext, access: Access, requestId: string, decision: 'APPROVED' | 'REJECTED', note: string | null, meta: RequestMeta): Promise<LeaveDecisionResult> {
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const current = await this.repo.lockRequest(tx, requestId);
      if (!current) {
        throw new NotFoundError('Leave request');
      }
      if (current.status !== 'PENDING') {
        throw new LeaveRequestClosedError(current.status);
      }
      const placement = await this.scope.assertUser(tx, access, 'leave:approve', current.userId);
      if (current.userId === ctx.userId) {
        throw new LeaveSelfApprovalError();
      }
      const type = await this.repo.findType(tx, current.leaveTypeId);
      if (current.stage === 'HR' && !(await this.repo.isHrApprover(tx, ctx.userId))) {
        throw new LeaveWrongStageError('HR');
      }
      if (decision === 'APPROVED' && current.stage === 'MANAGER' && type?.requiresHrApproval) {
        // The manager stage is decided; the request keeps waiting for HR. Nothing is reserved yet.
        const advanced = await this.repo.advanceToHrStage(tx, current.id);
        if (!advanced) {
          throw new LeaveRequestClosedError(current.status);
        }
        const decisionTime = this.clock.now();
        await this.audit(tx, ctx, meta, 'leave_request.manager_approved', current, advanced, type?.code ?? null, {
          decidedById: ctx.userId,
          decidedAt: decisionTime.toISOString(),
          noteLength: note?.length ?? 0,
        });
        return { request: this.view(advanced, typeBrief(type)), recompute: false };
      }
      if (decision === 'APPROVED') {
        await this.checkApprove(tx, placement, current);
        const closed = await this.close(tx, current, { status: 'APPROVED', decidedById: ctx.userId, decidedAt: this.clock.now(), decisionNote: note });
        for (const part of rangeDaysByYear(fromDateColumn(current.startDate), fromDateColumn(current.endDate), current.startDayPart, current.endDayPart)) {
          await this.balances.addUsedDays(tx, ctx.tenantId, current.userId, current.leaveTypeId, part.year, part.days);
        }
        await this.audit(tx, ctx, meta, 'leave_request.approved', current, closed, type?.code ?? null);
        await this.recompute.recomputeRange(tx, ctx.tenantId, current.userId, fromDateColumn(current.startDate), fromDateColumn(current.endDate), 'leave.approved');
        return { request: this.view(closed, typeBrief(type)), recompute: true };
      }
      const closed = await this.close(tx, current, { status: 'REJECTED', decidedById: ctx.userId, decidedAt: this.clock.now(), decisionNote: note });
      await this.audit(tx, ctx, meta, 'leave_request.rejected', current, closed, type?.code ?? null);
      await this.recompute.recomputeRange(tx, ctx.tenantId, current.userId, fromDateColumn(current.startDate), fromDateColumn(current.endDate), 'leave.rejected');
      return { request: this.view(closed, typeBrief(type)), recompute: true };
    });
    if (outcome.recompute) {
      await this.recompute.nudge(ctx.tenantId);
    }
    return { request: outcome.request };
  }

  /**
   * The checks a final approval must pass again: no approved leave of the same user on the same dates
   * (decided while this one was pending) and no holiday the range covers.
   */
  private async checkApprove(tx: TenantTransaction, placement: { siteId: string | null }, current: LeaveRequestRecord): Promise<void> {
    const start = fromDateColumn(current.startDate);
    const end = fromDateColumn(current.endDate);
    const overlaps = await this.repo.overlappingApproved(tx, current.userId, start, end);
    if (overlaps.length > 0) {
      const dates: string[] = [];
      for (const overlap of overlaps) {
        const from = maxDate(start, fromDateColumn(overlap.startDate));
        const to = minDate(end, fromDateColumn(overlap.endDate));
        for (const date of eachDate(from, to)) {
          dates.push(date);
        }
      }
      throw new LeaveOverlapError(dates.length > 0 ? dates : [start]);
    }
    const holidays = await this.repo.holidayDates(tx, placement.siteId, start, end);
    if (holidays.length > 0) {
      throw new LeaveHolidayConflictError(holidays);
    }
  }

  /** The days the range takes against each year's balance, after the open requests reserved theirs. */
  private async assertBalance(tx: TenantTransaction, userId: string, leaveTypeId: string, parts: YearPart[]): Promise<void> {
    const pending = await this.repo.pendingRequestsForType(tx, userId, leaveTypeId);
    const pendingByYear = new Map<number, number>();
    for (const request of pending) {
      for (const part of rangeDaysByYear(fromDateColumn(request.startDate), fromDateColumn(request.endDate), request.startDayPart, request.endDayPart)) {
        pendingByYear.set(part.year, (pendingByYear.get(part.year) ?? 0) + part.days);
      }
    }
    for (const part of parts) {
      const row = await this.repo.findBalance(tx, userId, leaveTypeId, part.year);
      const reserved = pendingByYear.get(part.year) ?? 0;
      const available = roundTenths((row ? Number(row.balanceDays) - Number(row.usedDays) : 0) - reserved);
      if (available < part.days) {
        throw new LeaveBalanceInsufficientError(Math.max(0, available), part.days);
      }
    }
  }

  /** Moves a still-pending request to a closed status; a concurrent decider loses and gets the 409. */
  private async close(tx: TenantTransaction, current: LeaveRequestRecord, data: { status: 'APPROVED' | 'REJECTED'; decidedById: string; decidedAt: Date; decisionNote: string | null }): Promise<LeaveRequestRecord> {
    const closed = await this.repo.closePending(tx, current.id, data);
    if (!closed) {
      throw new LeaveRequestClosedError(current.status);
    }
    return closed;
  }

  /**
   * A request as an audit row keeps: the reason and the decision note are free text that may hold personal
   * data, so only their lengths are written (docs/DECISIONS.md, "Leave choices").
   */
  private audit(tx: TenantTransaction, ctx: AuthContext, meta: RequestMeta, action: string, before: LeaveRequestRecord | undefined, after: LeaveRequestRecord, typeCode: string | null, managerDecision?: { decidedById: string; decidedAt: string; noteLength: number }): Promise<void> {
    return writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: 'USER',
      actorId: ctx.userId,
      action,
      entityType: 'LeaveRequest',
      entityId: after.id,
      before: before ? requestAuditView(before, typeCode) : undefined,
      after: requestAuditView(after, typeCode, managerDecision),
      meta,
    });
  }

  private view(record: LeaveRequestRecord, type: { code: string; name: string; active: boolean } | null): LeaveRequestView {
    return {
      id: record.id,
      userId: record.userId,
      leaveType: type ? { code: type.code, name: type.name, active: type.active } : null,
      startDate: fromDateColumn(record.startDate),
      endDate: fromDateColumn(record.endDate),
      startDayPart: record.startDayPart,
      endDayPart: record.endDayPart,
      days: record.days.toNumber(),
      reason: record.reason,
      status: record.status,
      stage: record.stage,
      decidedById: record.decidedById,
      decidedAt: record.decidedAt?.toISOString() ?? null,
      decisionNote: record.decisionNote,
      createdAt: record.createdAt.toISOString(),
      updatedAt: record.updatedAt.toISOString(),
    };
  }
}

function requestAuditView(record: LeaveRequestRecord, typeCode: string | null, managerDecision?: { decidedById: string; decidedAt: string; noteLength: number }) {
  const view = {
    userId: record.userId,
    leaveType: typeCode,
    startDate: fromDateColumn(record.startDate),
    endDate: fromDateColumn(record.endDate),
    days: record.days.toNumber(),
    status: record.status,
    stage: record.stage,
    decidedById: record.decidedById,
    decidedAt: record.decidedAt?.toISOString() ?? null,
    reasonLength: record.reason?.length ?? 0,
    decisionNoteLength: record.decisionNote?.length ?? 0,
  };
  return managerDecision ? { ...view, managerDecision } : view;
}

function typeBrief(type: { code: string; name: string; active: boolean } | null) {
  return type ? { code: type.code, name: type.name, active: type.active } : null;
}

function createdCursor(after: NameCursor | null): CreatedCursor | null {
  if (!after) {
    return null;
  }
  const createdAt = new Date(after.name);
  if (Number.isNaN(createdAt.getTime())) {
    throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
  }
  return { createdAt, id: after.id };
}

function maxDate(a: string, b: string): string {
  return a > b ? a : b;
}

function minDate(a: string, b: string): string {
  return a < b ? a : b;
}

function roundTenths(value: number): number {
  return Math.round(value * 10) / 10;
}
