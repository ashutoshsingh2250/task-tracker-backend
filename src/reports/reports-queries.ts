import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { shiftDurationMinutes, toDateColumn } from '../attendance/attendance-rules.js';
import { localDate } from '../common/timezone.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { type ReportColumns, REPORT_COLUMNS, type ReportType } from './reports.catalog.js';
import type { ReportData } from './reports.formats.js';
import { ReportsDataRepository } from './reports-data.repository.js';

const DAY_MS = 24 * 3_600_000;

/**
 * The standard reports (PROJECT_SPEC.md Section 8.8): one fixed column set per report, over the
 * caller's reports:read scope. The API reads rows inline and the worker builds exports and scheduled
 * report emails from the same rows, so the two never disagree.
 */
@Injectable()
export class ReportsQueries {
  constructor(private readonly repo: ReportsDataRepository) {}

  /** The report's title line and the context shown under it on the PDF. */
  title(type: ReportType, params: Record<string, unknown>, timezone: string): { title: string; context: string } {
    const contextParts: string[] = [];
    if (typeof params.from === 'string' && typeof params.to === 'string') {
      contextParts.push(`${params.from} to ${params.to}`);
    }
    if (typeof params.year === 'number') {
      contextParts.push(String(params.year));
    }
    const today = localDate(new Date(), timezone);
    if (contextParts.length === 0) {
      contextParts.push(type === 'overdue-tasks' ? `as of ${today}` : today);
    }
    return { title: type.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()), context: contextParts.join(', ') };
  }

  /** Builds one standard report's rows, in the caller's user scope, in the tenant's timezone. */
  async rowsFor(
    tx: TenantTransaction,
    tenantId: string,
    type: ReportType,
    params: Record<string, unknown>,
    userWhere: Prisma.UserWhereInput,
    timezone: string,
    now: Date,
    page?: { skip: number; take: number },
  ): Promise<ReportData> {
    const columns: ReportColumns = REPORT_COLUMNS[type];
    const rows: (string | number | null)[][] = [];
    const taskIds: (string | null)[] = [];
    switch (type) {
      case 'attendance-register':
        rows.push(...(await this.attendanceRegister(tx, params, userWhere, timezone, page)));
        break;
      case 'late-early':
      case 'overtime': {
        const from = typeof params.from === 'string' ? params.from : defaultFrom(params, timezone, now);
        const to = typeof params.to === 'string' ? params.to : localDate(now, timezone);
        if (page) userWhere = await this.repo.peoplePage(tx, userWhere, {
          attendanceDays: { some: { workDate: { gte: toDateColumn(from), lte: toDateColumn(to) } } },
        }, page);
        const days = await this.repo.attendanceDays(tx, userWhere, from, to);
        const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: days.map((row) => row.userId) } }] });
        const byUser = new Map<string, { late: number; early: number; overtime: number }>();
        for (const day of days) {
          let bucket = byUser.get(day.userId);
          if (!bucket) {
            bucket = { late: 0, early: 0, overtime: 0 };
            byUser.set(day.userId, bucket);
          }
          bucket.late += day.lateMinutes;
          bucket.early += day.earlyOutMinutes;
          bucket.overtime += day.overtimeMinutes;
        }
        for (const [userId, bucket] of byUser) {
          const person = personOf(names.get(userId));
          if (type === 'late-early') {
            rows.push([person, bucket.late, bucket.early]);
          } else {
            rows.push([person, bucket.overtime]);
          }
        }
        break;
      }
      case 'leave-balances': {
        const year = params.year === undefined ? Number(localDate(now, timezone).slice(0, 4)) : (params.year as number);
        const balances = await this.repo.leaveBalances(tx, userWhere, year, page);
        const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: balances.map((row) => row.userId) } }] });
        for (const balance of balances) {
          rows.push([
            personOf(names.get(balance.userId)),
            balance.leaveType.name,
            balance.year,
            balance.balanceDays.toNumber(),
            balance.usedDays.toNumber(),
            Number((balance.balanceDays.toNumber() - balance.usedDays.toNumber()).toFixed(2)),
          ]);
        }
        break;
      }
      case 'task-completion': {
        const from = typeof params.from === 'string' ? params.from : defaultFrom(params, timezone, now);
        const to = typeof params.to === 'string' ? params.to : localDate(now, timezone);
        if (page) userWhere = await this.repo.peoplePage(tx, userWhere, { assignedTasks: { some: { deletedAt: null } } }, page);
        const tasks = await this.repo.taskCompletion(tx, userWhere);
        const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: tasks.flatMap((row) => row.assigneeId ? [row.assigneeId] : []) } }] });
        const start = toDateColumn(from);
        const end = toDateColumn(to);
        const byUser = new Map<string, { completed: number; open: number }>();
        for (const task of tasks) {
          if (!task.assigneeId) {
            continue;
          }
          let bucket = byUser.get(task.assigneeId);
          if (!bucket) {
            bucket = { completed: 0, open: 0 };
            byUser.set(task.assigneeId, bucket);
          }
          if (task.status.category === 'DONE' && task.completedAt && task.completedAt >= start && task.completedAt <= end) {
            bucket.completed += 1;
          } else if (task.status.category !== 'DONE') {
            bucket.open += 1;
          }
        }
        for (const [userId, bucket] of byUser) {
          const total = bucket.completed + bucket.open;
          rows.push([personOf(names.get(userId)), bucket.completed, bucket.open, total === 0 ? 0 : Number(((bucket.completed / total) * 100).toFixed(1))]);
        }
        break;
      }
      case 'overdue-tasks': {
        const tasks = await this.repo.overdueTasks(tx, userWhere, now, page);
        const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: tasks.flatMap((row) => row.assigneeId ? [row.assigneeId] : []) } }] });
        for (const task of tasks) {
          const daysOverdue = task.dueAt ? Math.max(0, Math.floor((now.getTime() - task.dueAt.getTime()) / DAY_MS)) : null;
          if (page) taskIds.push(task.id);
          rows.push([task.title, personOf(task.assigneeId ? names.get(task.assigneeId) : undefined) ?? 'Unassigned', task.priority, task.dueAt ? localDate(task.dueAt, timezone) : null, daysOverdue]);
        }
        break;
      }
      case 'timesheet-utilization': {
        const from = typeof params.from === 'string' ? params.from : defaultFrom(params, timezone, now);
        const to = typeof params.to === 'string' ? params.to : localDate(now, timezone);
        const entries = await this.repo.utilization(tx, userWhere, from, to, page);
        const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: entries.map((row) => row.userId) } }] });
        for (const entry of entries) {
          if (page) taskIds.push(entry.task?.id ?? null);
          rows.push([personOf(names.get(entry.userId)), entry.task?.title ?? 'Unassigned task', entry.minutes]);
        }
        break;
      }
    }
    const { title, context } = this.title(type, params, timezone);
    return { type, title, headers: columns.headers, rows, context, ...(taskIds.length && { taskIds }) };
  }

  /** One row per person-day, with local times. */
  private async attendanceRegister(tx: TenantTransaction, params: Record<string, unknown>, userWhere: Prisma.UserWhereInput, timezone: string, page?: { skip: number; take: number }): Promise<(string | number | null)[][]> {
    const now = new Date();
    const from = typeof params.from === 'string' ? params.from : defaultFrom(params, timezone, now);
    const to = typeof params.to === 'string' ? params.to : localDate(now, timezone);
    const days = await this.repo.attendanceDays(tx, userWhere, from, to, page);
    const names = await this.repo.userNames(tx, !page ? userWhere : { AND: [userWhere, { id: { in: days.map((row) => row.userId) } }] });
    const rows: (string | number | null)[][] = [];
    for (const day of days) {
      const flexible = day.shiftFlexWindowMinutes != null;
      const target = day.shiftStartMinute != null && day.shiftEndMinute != null
        ? shiftDurationMinutes(day.shiftStartMinute, day.shiftEndMinute) - (day.shiftBreakMinutes ?? 0) : null;
      const expected = flexible && target && day.firstIn
        ? new Date(day.firstIn.getTime() + (target + Math.max(day.shiftBreakMinutes ?? 0, day.breakMinutes)) * 60_000) : null;
      rows.push([
        day.workDate.toISOString().slice(0, 10),
        personOf(names.get(day.userId)),
        day.status,
        formatLocalTime(day.firstIn, timezone),
        formatLocalTime(day.lastOut, timezone),
        day.workedMinutes,
        day.lateMinutes,
        day.earlyOutMinutes,
        day.overtimeMinutes,
        day.breakMinutes,
        target ? (flexible ? 'Flexible' : 'Fixed') : null, target, flexible ? day.earlyOutMinutes : null,
        formatLocalTime(expected, timezone), target ? Math.round(day.workedMinutes * 100 / target) : null,
      ]);
    }
    return rows;
  }
}

/** The default report window start: the start of the current month in the tenant's timezone. */
function defaultFrom(params: Record<string, unknown>, timezone: string, now: Date): string {
  return localDate(now, timezone).slice(0, 8) + '01';
}

/** How a person displays in a report: name, with the employee code in parentheses when set. */
export function personOf(user: { name: string; employeeCode: string | null } | undefined): string | null {
  if (!user) {
    return null;
  }
  return user.employeeCode ? `${user.name} (${user.employeeCode})` : user.name;
}

/** A timestamptz as HH:MM in the tenant's timezone, or null. */
export function formatLocalTime(at: Date | null, timezone: string): string | null {
  if (!at) {
    return null;
  }
  return new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
}