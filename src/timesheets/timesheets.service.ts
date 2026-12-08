import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import { type AuthContext, type RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type NameCursor, pageRequest, toKeyedPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { localDate } from '../common/timezone.js';
import { requireSomeField } from '../org/org-common.js';
import type { Prisma } from '../generated/prisma/client.js';
import { fromDateColumn } from '../attendance/attendance-rules.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import {
  TimesheetDateInvalidError,
  TimesheetDayEntryExistsError,
  TimesheetEntryLockedError,
  TimesheetEntryNotSubmittedError,
  TimesheetOwnershipError,
  TimesheetSelfApprovalError,
  TimesheetTaskInvalidError,
  TimesheetWeekEmptyError,
} from './timesheets-errors.js';
import { dayOverrun, startOfWeek, weekDates } from './timesheets-rules.js';
import {
  TimesheetsRepository,
  type TimeEntryCursor,
  type TimeEntryRecordWithTask,
} from './timesheets.repository.js';
import {
  type CreateTimeEntryDto,
  type TimeEntryView,
  type UpdateTimeEntryDto,
  type UpdateTimesheetSettingsDto,
  type UtilizationQueryDto,
  type UtilizationView,
  type WeekDecisionDto,
  type WeekDecisionResult,
  type WeekQueryDto,
  type WeekSubmitQueryDto,
  type WeekView,
  type TimesheetSettingsResponse,
  type PendingPage,
} from './timesheets.dto.js';

export interface SubmitResult {
  week: string;
  status: 'SUBMITTED';
  entryCount: number;
  minutesTotal: number;
}

/**
 * Timesheets (PROJECT_SPEC.md Section 8.6; deliverable 11; docs/DECISIONS.md, "Timesheets"). Daily
 * entries against tasks, in minutes, with notes: one entry per user per day. The week is the ISO week,
 * Monday through Sunday, named by its Monday. The owner drafts and edits entries, submits the week, and
 * an approver who reaches the owner with timesheets:approve decides it: approve moves every entry to
 * APPROVED (the utilization report counts only approved minutes), reject sends them back for edits and
 * resubmission. Nobody decides their own week. A day whose logged time exceeds its worked time by more
 * than the tenant tolerance warns in the week view; it is a warning, never a block.
 */
@Injectable()
export class TimesheetsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TimesheetsRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  // ------------------------------------------------- the owner's entries

  /** Creates the caller's entry for a day, today or earlier in the owner's timezone: one per day. */
  async create(ctx: AuthContext, access: Access, body: CreateTimeEntryDto, meta: RequestMeta): Promise<TimeEntryView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const placement = await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      if (body.workDate > localDate(this.clock.now(), timezone)) {
        throw new TimesheetDateInvalidError();
      }
      let task: { id: string; title: string } | null = null;
      if (body.taskId !== undefined) {
        task = await this.repo.findLiveTask(tx, body.taskId);
        if (!task) {
          throw new TimesheetTaskInvalidError('Pick a live task of your tenant, or log the time without one.');
        }
      }
      await this.repo.lockEntryOwner(tx, ctx.userId);
      if (await this.repo.entryForDay(tx, ctx.userId, body.workDate)) {
        throw new TimesheetDayEntryExistsError();
      }
      const created = await this.repo.createEntry(tx, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        taskId: task?.id ?? null,
        workDate: body.workDate,
        minutes: body.minutes,
        note: body.note ?? null,
        createdAt: this.clock.now(),
      });
      await this.audit(tx, ctx, meta, 'time_entry.created', 'TimeEntry', created.id, undefined, entrySnapshot(created));
      return this.view(created);
    });
  }

  /** The owner edits one of their still-open entries (draft or rejected); a submitted or approved week is read-only. */
  async update(ctx: AuthContext, access: Access, entryId: string, body: UpdateTimeEntryDto, meta: RequestMeta): Promise<TimeEntryView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const entry = await this.repo.lockEntry(tx, entryId);
      if (!entry) {
        throw new NotFoundError('Time entry');
      }
      if (entry.userId !== ctx.userId) {
        throw new TimesheetOwnershipError();
      }
      if (entry.status !== 'DRAFT' && entry.status !== 'REJECTED') {
        throw new TimesheetEntryLockedError(entry.status);
      }
      const data: { minutes?: number; taskId?: string | null; note?: string | null } = {};
      if (body.minutes !== undefined) {
        data.minutes = body.minutes;
      }
      if (body.taskId !== undefined) {
        if (body.taskId === null) {
          data.taskId = null;
        } else {
          const task = await this.repo.findLiveTask(tx, body.taskId);
          if (!task) {
            throw new TimesheetTaskInvalidError('Pick a live task of your tenant, or log the time without one.');
          }
          data.taskId = task.id;
        }
      }
      if (body.note !== undefined) {
        data.note = body.note;
      }
      const updated = await this.repo.updateEntry(tx, entryId, data);
      await this.audit(tx, ctx, meta, 'time_entry.updated', 'TimeEntry', entryId, entrySnapshot(entry), entrySnapshot(updated));
      return this.view(updated);
    });
  }

  /** The owner removes one of their still-open entries (draft or rejected). */
  async delete(ctx: AuthContext, access: Access, entryId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const entry = await this.repo.lockEntry(tx, entryId);
      if (!entry) {
        throw new NotFoundError('Time entry');
      }
      if (entry.userId !== ctx.userId) {
        throw new TimesheetOwnershipError();
      }
      if (entry.status !== 'DRAFT' && entry.status !== 'REJECTED') {
        throw new TimesheetEntryLockedError(entry.status);
      }
      await this.repo.deleteOpenEntry(tx, entryId);
      await this.audit(tx, ctx, meta, 'time_entry.deleted', 'TimeEntry', entryId, entrySnapshot(entry), undefined);
    });
  }

  // ------------------------------------------------- the owner's week

  /** The caller's week, with the overrun warning per day against the tenant tolerance. */
  async week(ctx: AuthContext, access: Access, query: WeekQueryDto): Promise<WeekView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const placement = await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      const monday = this.mondayOf(query.week, timezone);
      const entries = await this.repo.listWeekEntries(tx, ctx.userId, monday, true);
      const worked = await this.repo.workedMinutesForWeek(tx, ctx.userId, monday);
      const settings = this.repo.timesheetSettingsOf(await this.repo.rawTenantSettings(tx, ctx.tenantId));
      const tolerance = settings.workLogToleranceMinutes;
      const loggedByDate = new Map<string, number>();
      for (const entry of entries) {
        const date = fromDateColumn(entry.workDate);
        loggedByDate.set(date, (loggedByDate.get(date) ?? 0) + entry.minutes);
      }
      const days: WeekView['days'] = [];
      const overruns: string[] = [];
      let totalMinutes = 0;
      for (const date of weekDates(monday)) {
        const loggedMinutes = loggedByDate.get(date) ?? 0;
        const workedValue = worked.get(date) ?? null;
        const hasContent = loggedMinutes > 0 || worked.has(date);
        if (!hasContent) {
          continue;
        }
        totalMinutes += loggedMinutes;
        const overrun = dayOverrun(date, loggedMinutes, workedValue, tolerance);
        days.push({ date, loggedMinutes, workedMinutes: overrun.workedMinutes, toleranceMinutes: tolerance, exceeds: overrun.exceeds });
        if (overrun.exceeds) {
          overruns.push(date);
        }
      }
      return { week: monday, entries: entries.map((entry) => this.view(entry)), days, totalMinutes, overruns };
    });
  }

  /** The owner submits their week: every open entry (draft or rejected) becomes SUBMITTED. */
  async submit(ctx: AuthContext, access: Access, query: WeekSubmitQueryDto, meta: RequestMeta): Promise<SubmitResult> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const placement = await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      const monday = this.mondayOf(query.week, timezone);
      const submittedAt = this.clock.now();
      const moved = await this.repo.submitWeek(tx, ctx.userId, monday, submittedAt);
      if (moved === 0) {
        throw new TimesheetWeekEmptyError();
      }
      const summary = await this.repo.weekSummary(tx, ctx.userId, monday, ['SUBMITTED']);
      await this.audit(tx, ctx, meta, 'timesheet_week.submitted', 'TimesheetWeek', null, undefined, {
        week: monday,
        entryCount: summary.count,
        minutesTotal: summary.minutes,
        submittedAt: submittedAt.toISOString(),
      });
      return { week: monday, status: 'SUBMITTED', entryCount: summary.count, minutesTotal: summary.minutes };
    });
  }

  // ------------------------------------------------- the approver

  /** SUBMITTED entries of the people timesheets:approve reaches, the caller's own excluded, oldest first. */
  async pending(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }): Promise<PendingPage> {
    const { limit, after } = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'timesheets:approve');
      const rows = await this.repo.listPending(tx, users, ctx.userId, limit, entryCursor(after));
      return toKeyedPage(rows, limit, (row) => row.createdAt.toISOString(), (row) => ({
        entry: this.view(row),
        requester: { id: row.user.id, name: row.user.name, employeeCode: row.user.employeeCode, managerId: row.user.managerId },
      }));
    });
  }

  /** Approves the target user's SUBMITTED week: every entry moves to APPROVED and counts for utilization. */
  approve(ctx: AuthContext, access: Access, targetUserId: string, body: WeekDecisionDto, meta: RequestMeta): Promise<WeekDecisionResult> {
    return this.decide(ctx, access, targetUserId, 'APPROVED', body, meta);
  }

  /** Rejects the target user's SUBMITTED week: every entry goes back to the owner to edit and resubmit. */
  reject(ctx: AuthContext, access: Access, targetUserId: string, body: WeekDecisionDto, meta: RequestMeta): Promise<WeekDecisionResult> {
    return this.decide(ctx, access, targetUserId, 'REJECTED', body, meta);
  }

  /**
   * One decision per submitted week, per user. The row-level conditional update lets the first decider win;
   * a concurrent one finds the week no longer SUBMITTED and gets the not-submitted conflict. Nobody decides
   * their own week.
   */
  private async decide(ctx: AuthContext, access: Access, targetUserId: string, decision: 'APPROVED' | 'REJECTED', body: WeekDecisionDto, meta: RequestMeta): Promise<WeekDecisionResult> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const placement = await this.scope.assertUser(tx, access, 'timesheets:approve', targetUserId);
      if (targetUserId === ctx.userId) {
        throw new TimesheetSelfApprovalError();
      }
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      const monday = this.mondayOf(body.week, timezone);
      const decidedAt = this.clock.now();
      const data: { status: 'APPROVED' | 'REJECTED'; approvedById?: string; approvedAt?: Date } =
        decision === 'APPROVED' ? { status: 'APPROVED', approvedById: ctx.userId, approvedAt: decidedAt } : { status: 'REJECTED' };
      const moved = await this.repo.decideWeek(tx, targetUserId, monday, data);
      if (moved === 0) {
        throw new TimesheetEntryNotSubmittedError();
      }
      const summary = await this.repo.weekSummary(tx, targetUserId, monday, [decision]);
      await this.audit(tx, ctx, meta, `timesheet_week.${decision.toLowerCase()}`, 'TimesheetWeek', null, undefined, {
        week: monday,
        status: decision,
        entryCount: summary.count,
        minutesTotal: summary.minutes,
        decidedById: ctx.userId,
        decidedAt: decidedAt.toISOString(),
      });
      return { week: monday, status: decision, entryCount: summary.count, minutesTotal: summary.minutes };
    });
  }

  /** The approved minutes of the people timesheets:read reaches, by user and task, in the window: the utilization report. */
  async utilization(ctx: AuthContext, access: Access, query: UtilizationQueryDto): Promise<UtilizationView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const reach = await this.scope.reach(tx, access, 'timesheets:read');
      const placement = await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      const timezone = (await this.repo.siteTimezone(tx, placement.siteId)) ?? (await this.repo.tenantTimezone(tx, ctx.tenantId));
      const today = localDate(this.clock.now(), timezone);
      const from = query.from ?? `${today.slice(0, 8)}01`;
      const to = query.to ?? today;
      if (from > to) {
        throw new RequestValidationError([{ field: 'from', messages: ['The window start must be at or before the end.'] }]);
      }
      const userWhere: Prisma.UserWhereInput = reach.all ? {} : { id: { in: reach.userIds } };
      const rows = await this.repo.utilizationForUsers(tx, userWhere, from, to);
      const userIds = [...new Set(rows.map((row) => row.userId))];
      const taskIds = [...new Set(rows.map((row) => row.taskId).filter((id): id is string => id !== null))];
      const users = await this.repo.usersByIds(tx, userIds);
      const tasks = await this.repo.tasksByIds(tx, taskIds);
      const userById = new Map(users.map((user) => [user.id, user]));
      const taskById = new Map(tasks.map((task) => [task.id, task]));
      const byUser = new Map<string, { total: number; byTask: Map<string | null, number> }>();
      for (const row of rows) {
        let bucket = byUser.get(row.userId);
        if (!bucket) {
          bucket = { total: 0, byTask: new Map() };
          byUser.set(row.userId, bucket);
        }
        bucket.total += row.minutes;
        const key = row.taskId;
        bucket.byTask.set(key, (bucket.byTask.get(key) ?? 0) + row.minutes);
      }
      const usersView: UtilizationView['users'] = [...byUser.entries()]
        .filter(([userId]) => userById.has(userId))
        .map(([userId, bucket]) => ({
          userId,
          name: userById.get(userId)!.name,
          totalMinutes: bucket.total,
          byTask: [...bucket.byTask.entries()]
            .map(([taskId, minutes]) => ({
              taskId,
              task: taskId !== null ? (taskById.get(taskId) ? { id: taskById.get(taskId)!.id, title: taskById.get(taskId)!.title } : null) : null,
              minutes,
            }))
            .sort((a, b) => b.minutes - a.minutes),
        }))
        .sort((a, b) => b.totalMinutes - a.totalMinutes);
      return { from, to, users: usersView };
    });
  }

  // ------------------------------------------------- tenant settings

  /** The tenant's effective timesheets settings; the tolerance is the ISO-week overrun threshold. */
  async settings(ctx: AuthContext, access: Access): Promise<TimesheetSettingsResponse> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'timesheets:read', ctx.userId);
      return this.repo.timesheetSettingsOf(await this.repo.rawTenantSettings(tx, ctx.tenantId));
    });
  }

  /** Sets the tenant's tolerance: how far logged time may exceed worked time before the week view warns. */
  async updateSettings(ctx: AuthContext, access: Access, body: UpdateTimesheetSettingsDto, meta: RequestMeta): Promise<TimesheetSettingsResponse> {
    this.scope.assertAtTenant(access, 'settings:write', 'Changing timesheet settings');
    requireSomeField(body, ['workLogToleranceMinutes']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const settings = asObject(await this.repo.lockTenantSettings(tx, ctx.tenantId));
      const before = this.repo.timesheetSettingsOf(await this.repo.rawTenantSettings(tx, ctx.tenantId));
      const tolerance = body.workLogToleranceMinutes as number;
      const timesheets: Prisma.InputJsonObject = {
        ...((settings as { timesheets?: Prisma.InputJsonObject }).timesheets ?? {}),
        workLogToleranceMinutes: tolerance,
      };
      await this.repo.updateTenantSettings(tx, ctx.tenantId, { ...settings, timesheets });
      const after = { workLogToleranceMinutes: tolerance };
      await this.audit(tx, ctx, meta, 'timesheet_settings.updated', 'Tenant', ctx.tenantId, { workLogToleranceMinutes: before.workLogToleranceMinutes }, { workLogToleranceMinutes: after.workLogToleranceMinutes });
      return after;
    });
  }

  // ------------------------------------------------- helpers

  /** The Monday of the named week, defaulting to the week that contains "today" in the given timezone. */
  private mondayOf(week: string | undefined, timezone: string): string {
    return startOfWeek(week ?? localDate(this.clock.now(), timezone));
  }

  private view(entry: TimeEntryRecordWithTask): TimeEntryView {
    return {
      id: entry.id,
      workDate: fromDateColumn(entry.workDate),
      taskId: entry.taskId,
      task: entry.task ? { id: entry.task.id, title: entry.task.title } : null,
      minutes: entry.minutes,
      note: entry.note,
      status: entry.status,
      submittedAt: entry.submittedAt ? entry.submittedAt.toISOString() : null,
      approvedById: entry.approvedById,
      approvedAt: entry.approvedAt ? entry.approvedAt.toISOString() : null,
      createdAt: entry.createdAt.toISOString(),
      updatedAt: entry.updatedAt.toISOString(),
    };
  }

  private async audit(
    tx: TenantTransaction,
    ctx: AuthContext,
    meta: RequestMeta,
    action: string,
    entityType: string,
    entityId: string | null,
    before: Prisma.InputJsonObject | undefined,
    after: Prisma.InputJsonObject | undefined,
  ): Promise<void> {
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: 'USER',
      actorId: ctx.userId,
      action,
      entityType,
      entityId,
      before,
      after,
      meta,
    });
  }
}

/**
 * A time entry as an audit row keeps: the note is free text that may hold personal data, so it is never
 * written (docs/DECISIONS.md, "Timesheets"). Ids, numbers, enums, and dates only.
 */
function entrySnapshot(entry: TimeEntryRecordWithTask): Prisma.InputJsonObject {
  return {
    workDate: fromDateColumn(entry.workDate),
    taskId: entry.taskId,
    minutes: entry.minutes,
    status: entry.status,
    submittedAt: entry.submittedAt ? entry.submittedAt.toISOString() : null,
    approvedById: entry.approvedById,
    approvedAt: entry.approvedAt ? entry.approvedAt.toISOString() : null,
  };
}

/** The Monday of the week named by an arbitrary date, or null: the cursor into the pending queue. */
function entryCursor(after: NameCursor | null): TimeEntryCursor | null {
  if (!after) {
    return null;
  }
  const createdAt = new Date(after.name);
  if (Number.isNaN(createdAt.getTime())) {
    throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
  }
  return { createdAt, id: after.id };
}

function asObject(value: Prisma.JsonValue): Prisma.InputJsonObject {
  return (typeof value === 'object' && value !== null ? value : {}) as Prisma.InputJsonObject;
}
