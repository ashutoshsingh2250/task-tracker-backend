import { DEFAULT_PAGE_SIZE, type PageQueryDto } from '../common/pagination.js';
import { Inject, Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import { type AuthContext, type RequestMeta } from '../auth/auth-context.js';
import { AttendancePolicyService } from '../attendance/attendance-policy.service.js';
import { AttendanceDayService } from '../attendance/attendance-day.service.js';
import { punchWorkDate } from '../attendance/punch.repository.js';
import { Clock } from '../common/clock.js';
import { RequestValidationError } from '../common/problems.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { REPORT_STORAGE, type ExportStorage } from './export-storage.js';
import { type ReportType, isReportType, reportParamErrors, REPORT_TYPES } from './reports.catalog.js';
import { type ReportData } from './reports.formats.js';
import { ReportsQueries } from './reports-queries.js';
import { ReportsRepository } from './reports.repository.js';
import { UnknownReportTypeError } from './reports.errors.js';
import type { Prisma } from '../generated/prisma/client.js';
import { addDays, localDate, zonedInstant } from '../common/timezone.js';
import { REPORT_EXPORTS_QUEUE, type ExportJob } from './reports.processor.js';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

type ScopeUsers = { where: Prisma.UserWhereInput; all: boolean; userIds: string[] | null };
/**
 * Reports and exports (PROJECT_SPEC.md Section 8.8, deliverable 13). Standard reports are read inline
 * with reports:read; a report can also be requested as a CSV, XLSX, or PDF export, which the worker
 * builds, uploads to object storage, and hands back as a signed URL that expires after 15 minutes
 * (reports:export). Scheduled reports are generated and emailed on an interval by the worker's sweep.
 */
@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: ReportsRepository,
    private readonly queries: ReportsQueries,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    @Inject(REPORT_STORAGE) private readonly storage: ExportStorage,
    @Inject(getQueueToken(REPORT_EXPORTS_QUEUE)) private readonly exports: Queue<ExportJob>,
    private readonly policies: AttendancePolicyService,
    private readonly attendanceDays: AttendanceDayService,
  ) {}

  /** The catalog of reports a caller can read or export. */
  catalog(): { types: readonly string[] } {
    return { types: REPORT_TYPES };
  }

  /** Reads one standard report's rows, in the caller's reports:read scope. */
  async read(ctx: AuthContext, access: Access, type: string, params: Record<string, unknown>, page: PageQueryDto = {}): Promise<ReportData & { nextCursor: string | null }> {
    const limit = Number(page.limit ?? DEFAULT_PAGE_SIZE);
    if (page.cursor !== undefined && !/^r[1-9][0-9]{0,8}$/.test(page.cursor)) {
      throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
    }
    const skip = page.cursor ? Number(page.cursor.slice(1)) : 0;
    const reportType = requireReportType(type);
    const paramErrors = reportParamErrors(reportType, params);
    if (paramErrors.length > 0) {
      throw new RequestValidationError(paramErrors);
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const reach = await this.userWhere(tx, access);
      const timezone = await this.tenantTimezone(tx, ctx.tenantId);
      const data = await this.queries.rowsFor(tx, ctx.tenantId, reportType, params, reach.where, timezone, this.clock.now(), { skip, take: limit + 1 });
      return { ...data, taskIds: data.taskIds?.slice(0, limit), rows: data.rows.slice(0, limit), nextCursor: data.rows.length > limit ? 'r' + (skip + limit) : null };
    });
  }

  /** Queues an export of a standard report; the worker builds it and a signed URL appears when ready. */
  async requestExport(ctx: AuthContext, access: Access, type: string, format: string, params: Record<string, unknown>, meta: RequestMeta): Promise<{ id: string; status: 'QUEUED' }> {
    const reportType = requireReportType(type);
    const reportFormat = requireFormat(format);
    const paramErrors = reportParamErrors(reportType, params);
    if (paramErrors.length > 0) {
      throw new RequestValidationError(paramErrors);
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const reach = await this.userWhere(tx, access);
      const scopeUserIds = reach.all ? null : reach.userIds;
      const row = await this.repo.createExport(tx, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        reportType: reportType,
        format: reportFormat,
        params: params as Prisma.InputJsonObject,
        scopeUserIds,
        createdAt: this.clock.now(),
      });
      await writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action: 'report.export_requested', entityType: 'ReportExport', entityId: row.id, after: { reportType, format, scopeUserIds: scopeUserIds === null ? 'tenant' : scopeUserIds.length }, meta });
      await this.queueExport(ctx.tenantId, row.id);
      return { id: row.id, status: 'QUEUED' as const };
    });
  }

  /** The status of an export; when READY, a signed GET URL valid for 15 minutes. The requester reads theirs only. */
  async exportStatus(ctx: AuthContext, id: string): Promise<{ id: string; status: string; url: string | null; error: string | null }> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const row = await this.repo.findExport(tx, id);
      if (!row) {
        throw new NotFoundError('Report export');
      }
      if (row.userId !== ctx.userId) {
        throw new NotFoundError('Report export');
      }
      if (row.status === 'READY') {
        if (!this.storage.available) {
          throw new NotFoundError('Report export');
        }
        const url = await this.storage.presignView(row.objectKey!, contentTypeOf(row.format));
        return { id: row.id, status: row.status, url, error: null };
      }
      if (row.status === 'FAILED') {
        return { id: row.id, status: row.status, url: null, error: row.error };
      }
      return { id: row.id, status: row.status, url: null, error: null };
    });
  }

  /** The caller's exports, newest first. */
  async listExports(ctx: AuthContext): Promise<{ id: string; reportType: string; format: string; status: string; createdAt: string }[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await tx.reportExport.findMany({ where: { userId: ctx.userId }, orderBy: { createdAt: 'desc' }, select: { id: true, reportType: true, format: true, status: true, createdAt: true } });
      return rows.map((row) => ({ id: row.id, reportType: row.reportType, format: row.format, status: row.status, createdAt: row.createdAt.toISOString() }));
    });
  }

  private queueExport(tenantId: string, exportId: string): Promise<void> {
    return this.exports
      .add('export', { tenantId, exportId }, { attempts: 3, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { age: 24 * 3_600_000 } })
      .then(() => undefined)
      .catch(() => undefined);
  }

  // ------------------------------------------------- scope and settings helpers

  /** A Prisma user filter from the caller's reports:read reach; throws when the key is missing. */
  private async userWhere(tx: TenantTransaction, access: Access): Promise<ScopeUsers> {
    if (!access.has('reports:read')) {
      throw new RequestValidationError([{ field: 'permission', messages: ['reports:read is required.'] }]);
    }
    const where = await this.scope.userWhere(tx, access, 'reports:read');
    const all = access.hasAtTenant('reports:read');
    if (all) {
      return { where, all: true, userIds: null };
    }
    const users = await tx.user.findMany({ where, select: { id: true } });
    return { where, all: false, userIds: users.map((user) => user.id) };
  }

  private async tenantTimezone(tx: TenantTransaction, tenantId: string): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return tenant.timezone;
  }

  // ------------------------------------------------- scheduled reports

  /** Schedules a report to be generated and emailed to the caller on an interval (basic). */
  async createSchedule(ctx: AuthContext, access: Access, type: string, format: string, params: Record<string, unknown>, intervalDays: number, meta: RequestMeta): Promise<{ id: string; nextRunAt: string }> {
    const reportType = requireReportType(type);
    const reportFormat = requireFormat(format);
    const paramErrors = reportParamErrors(reportType, params);
    if (paramErrors.length > 0) {
      throw new RequestValidationError(paramErrors);
    }
    if (!Number.isInteger(intervalDays) || intervalDays < 1 || intervalDays > 366) {
      throw new RequestValidationError([{ field: 'intervalDays', messages: ['A whole number of days, 1 to 366.'] }]);
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const reach = await this.userWhere(tx, access);
      const scopeUserIds = reach.all ? null : reach.userIds;
      const now = this.clock.now();
      const row = await this.repo.createSchedule(tx, {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        reportType,
        format: reportFormat,
        params: params as Prisma.InputJsonObject,
        intervalDays,
        nextRunAt: now,
        scopeUserIds,
      });
      await writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action: 'report.schedule_created', entityType: 'ReportSchedule', entityId: row.id, after: { reportType, format, intervalDays }, meta });
      return { id: row.id, nextRunAt: row.nextRunAt.toISOString() };
    });
  }

  /** The caller's scheduled reports, most recently created first. */
  async listSchedules(ctx: AuthContext): Promise<{ id: string; type: string; format: string; params: Record<string, unknown>; intervalDays: number; nextRunAt: string; lastRunLocalDate: string | null }[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await this.repo.listSchedules(tx, ctx.userId);
      return rows.map((row) => ({
        id: row.id,
        type: row.reportType,
        format: row.format,
        params: (row.params ?? {}) as Record<string, unknown>,
        intervalDays: row.intervalDays,
        nextRunAt: row.nextRunAt.toISOString(),
        lastRunLocalDate: row.lastRunLocalDate ? row.lastRunLocalDate.toISOString().slice(0, 10) : null,
      }));
    });
  }

  /** Cancels the caller's scheduled report. */
  async deleteSchedule(ctx: AuthContext, id: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const row = await this.repo.findSchedule(tx, id);
      if (!row || row.userId !== ctx.userId) {
        throw new NotFoundError('Report schedule');
      }
      await this.repo.deleteSchedule(tx, id);
      await writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action: 'report.schedule_removed', entityType: 'ReportSchedule', entityId: id, before: { reportType: row.reportType, format: row.format }, meta });
    });
  }

  // ------------------------------------------------- the Today screen

  /**
   * The role-based Today screen (PROJECT_SPEC.md Section 8.8): the caller's own punch state, due
   * tasks, and leave, across the whole caller's scope - an employee sees themselves, a manager or
   * admin the team, and flagged items surface to approvers.
   */
  async today(ctx: AuthContext, access: Access): Promise<TodayView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const userWhere = await this.scope.userWhere(tx, access, 'attendance:read');
      const now = this.clock.now();
      const tenantTimezone = await this.tenantTimezone(tx, ctx.tenantId);
      const today = localDate(now, tenantTimezone);
      const actor = await tx.user.findUniqueOrThrow({ where: { id: ctx.userId }, select: { site: true } });
      const timezone = actor.site && !actor.site.deletedAt ? actor.site.timezone : tenantTimezone;
      const currentWorkDate = localDate(now, timezone);
      const session = await this.attendanceDays.sessionState(tx, ctx.tenantId, ctx.userId, timezone);
      const sessionDate = session.last ? punchWorkDate(session.last, timezone) : null;
      const openSession = session.last?.type === 'IN' && session.closesAt !== null && now < session.closesAt;
      const punchWorkDateToShow = sessionDate && (sessionDate === currentWorkDate || openSession) ? sessionDate : currentWorkDate;
      const myDay = await this.attendanceDays.evaluate(tx, ctx.tenantId, ctx.userId, punchWorkDateToShow);
      const flagged = await tx.punch.count({ where: { status: 'FLAGGED', source: { not: 'REGULARIZATION' }, reviews: { none: {} }, userId: { not: ctx.userId }, user: userWhere } });
      const start = zonedInstant(today, 0, tenantTimezone);
      const end = zonedInstant(addDays(today, 1), 0, tenantTimezone);
      const taskRows = await tx.task.findMany({
        where: {
          deletedAt: null,
          assignee: userWhere,
          status: { category: { not: 'DONE' } },
          OR: [{ dueAt: { lt: end } }, { startAt: { gte: start, lt: end } }],
        },
        select: { id: true, title: true, dueAt: true, startAt: true, priority: true },
        orderBy: [{ dueAt: 'asc' }, { startAt: 'asc' }, { id: 'asc' }],
      });
      const dueTasks: TodayView['dueTasks'] = [];
      const startingTasks: TodayView['startingTasks'] = [];
      for (const { id, title, priority, dueAt, startAt } of taskRows) {
        if (dueAt && dueAt < end) dueTasks.push({ id, title, priority, dueAt: dueAt.toISOString() });
        else if (startAt) startingTasks.push({ id, title, priority, startAt: startAt.toISOString() });
      }
      const balanceRows = await tx.leaveBalance.findMany({ where: { user: userWhere, year: Number(today.slice(0, 4)) }, select: { balanceDays: true, usedDays: true, leaveType: { select: { name: true } } } });
      const policy = actor.site && !actor.site.deletedAt
        ? await this.policies.effectivePolicyForSite(tx, ctx.tenantId, actor.site)
        : await this.policies.effectivePolicyForTenant(tx, ctx.tenantId);
      const storedDay = myDay.punchCount > 0
        ? myDay.result
        : myDay.stored
          ? { status: myDay.stored.status, workedMinutes: myDay.stored.workedMinutes, firstIn: myDay.stored.firstIn, lastOut: myDay.stored.lastOut }
          : null;
      return {
        asOf: now.toISOString(),
        date: today,
        punchState: storedDay ? { status: storedDay.status, workedMinutes: storedDay.workedMinutes, firstIn: storedDay.firstIn?.toISOString() ?? null, lastOut: storedDay.lastOut?.toISOString() ?? null } : null,
        punchSession: { open: openSession, startedAt: openSession ? session.last!.serverTime.toISOString() : null },
        accuracyThresholdM: policy.accuracyThresholdM,
        flaggedCount: flagged,
        dueTasks,
        startingTasks,
        leave: balanceRows.map((b) => ({ type: b.leaveType.name, balance: b.balanceDays.toNumber(), used: b.usedDays.toNumber(), remaining: b.balanceDays.toNumber() - b.usedDays.toNumber() })),
      };
    });
  }
}

/** Today's view shape, documented for the controller. */
export interface TodayView {
  accuracyThresholdM: number;
  asOf: string;
  date: string;
  punchState: { status: string; workedMinutes: number; firstIn: string | null; lastOut: string | null } | null;
  punchSession: { open: boolean; startedAt: string | null };
  flaggedCount: number;
  startingTasks: { id: string; title: string; startAt: string; priority: string }[];
  dueTasks: { id: string; title: string; dueAt: string; priority: string }[];
  leave: { type: string; balance: number; used: number; remaining: number }[];
}

/** A report type the exporter does not recognize is a 400, naming the keys it knows. */
function requireReportType(type: string): ReportType {
  if (isReportType(type)) {
    return type;
  }
  throw new UnknownReportTypeError(type);
}

const FORMATS = ['CSV', 'XLSX', 'PDF'] as const;
type ReportFormatValue = (typeof FORMATS)[number];

function requireFormat(format: string): ReportFormatValue {
  const upper = String(format).toUpperCase();
  if ((FORMATS as readonly string[]).includes(upper)) {
    return upper as ReportFormatValue;
  }
  throw new RequestValidationError([{ field: 'format', messages: [`One of: ${FORMATS.join(', ')}.`] }]);
}

function contentTypeOf(format: string): string {
  switch (format.toUpperCase()) {
    case 'CSV':
      return 'text/csv; charset=utf-8';
    case 'XLSX':
      return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    case 'PDF':
      return 'application/pdf';
    default:
      return 'application/octet-stream';
  }
}
