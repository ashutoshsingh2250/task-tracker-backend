import { Injectable } from '@nestjs/common';
import type { Prisma, TimeEntryStatus } from '../generated/prisma/client.js';
import { toDateColumn } from '../attendance/attendance-rules.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

const ENTRY_SELECT = {
  id: true,
  userId: true,
  taskId: true,
  workDate: true,
  minutes: true,
  note: true,
  status: true,
  submittedAt: true,
  approvedById: true,
  approvedAt: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.TimeEntrySelect;

export type TimeEntryRecord = Prisma.TimeEntryGetPayload<{ select: typeof ENTRY_SELECT }>;

const ENTRY_WITH_TASK_SELECT = {
  ...ENTRY_SELECT,
  task: { select: { id: true, title: true } },
} satisfies Prisma.TimeEntrySelect;

export type TimeEntryRecordWithTask = Prisma.TimeEntryGetPayload<{ select: typeof ENTRY_WITH_TASK_SELECT }>;

const PENDING_SELECT = { ...ENTRY_WITH_TASK_SELECT, user: { select: { id: true, name: true, employeeCode: true, managerId: true } } } satisfies Prisma.TimeEntrySelect;
export type PendingTimeEntryRecord = Prisma.TimeEntryGetPayload<{ select: typeof PENDING_SELECT }>;

export interface NewTimeEntry {
  tenantId: string;
  userId: string;
  taskId: string | null;
  workDate: string;
  minutes: number;
  note: string | null;
  createdAt: Date;
}

export interface TimeEntryCursor {
  createdAt: Date;
  id: string;
}

/** The tenant's timesheets settings: the worked-minutes tolerance for the overrun warning. */
export interface TimesheetSettingsView {
  workLogToleranceMinutes: number;
}

/** The ISO-week tolerance of logged minutes that is not a warning (docs/DECISIONS.md, "Timesheets"). */
const DEFAULT_TOLERANCE_MINUTES = 30;
const TOLERANCE_LIMITS = { min: 0, max: 480 } as const;

/**
 * Prisma access for time entries (PROJECT_SPEC.md Section 8.6). A week is the ISO week, Monday through
 * Sunday, named by its Monday. Drafts and rejections stay the owner's to edit; SUBMITTED and APPROVED
 * weeks are read-only until the next decision.
 */
@Injectable()
export class TimesheetsRepository {
  // ------------------------------------------------- entries

  /** The user's own entries for a week (by its Monday), oldest first, with their task when asked. */
  listWeekEntries(tx: TenantTransaction, userId: string, monday: string, includeTask: true): Promise<TimeEntryRecordWithTask[]>;
  listWeekEntries(tx: TenantTransaction, userId: string, monday: string, includeTask?: false): Promise<TimeEntryRecord[]>;
  async listWeekEntries(tx: TenantTransaction, userId: string, monday: string, includeTask = false): Promise<TimeEntryRecordWithTask[]> {
    const where: Prisma.TimeEntryWhereInput = { userId, workDate: { gte: toDateColumn(monday), lt: toDateColumn(advanceWeek(monday)) } };
    const select = includeTask ? ENTRY_WITH_TASK_SELECT : ENTRY_SELECT;
    const rows = await tx.timeEntry.findMany({ where, select, orderBy: [{ workDate: 'asc' }, { id: 'asc' }] });
    return rows as TimeEntryRecordWithTask[];
  }

  /** The user's entry for one day, any status: at most one entry per day. */
  entryForDay(tx: TenantTransaction, userId: string, workDate: string): Promise<{ id: string; status: string } | null> {
    return tx.timeEntry.findFirst({ where: { userId, workDate: toDateColumn(workDate) }, select: { id: true, status: true } });
  }

  /** The entry row, locked FOR UPDATE until the transaction ends, so a concurrent edit or delete loses the race. */
  async lockEntry(tx: TenantTransaction, id: string): Promise<TimeEntryRecordWithTask | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM time_entries WHERE id = ${id}::uuid FOR UPDATE`;
    if (rows.length === 0) {
      return null;
    }
    return tx.timeEntry.findUnique({ where: { id }, select: ENTRY_WITH_TASK_SELECT });
  }

  /** How many entries of a status a user has in a week, and their minutes: the submit and decide responses. */
  async weekSummary(tx: TenantTransaction, userId: string, monday: string, statuses: readonly string[]): Promise<{ count: number; minutes: number }> {
    const result = await tx.timeEntry.aggregate({
      where: { userId, status: { in: [...statuses] as TimeEntryStatus[] }, workDate: { gte: toDateColumn(monday), lt: toDateColumn(advanceWeek(monday)) } },
      _count: { _all: true },
      _sum: { minutes: true },
    });
    return { count: result._count?._all ?? 0, minutes: result._sum?.minutes ?? 0 };
  }

  async findEntry(tx: TenantTransaction, id: string): Promise<TimeEntryRecordWithTask | null> {
    return tx.timeEntry.findUnique({ where: { id }, select: ENTRY_WITH_TASK_SELECT });
  }

  /** The user's draft and rejected entries for a day, so a new entry does not duplicate the day. */
  openEntriesForDay(tx: TenantTransaction, userId: string, workDate: string): Promise<TimeEntryRecord[]> {
    return tx.timeEntry.findMany({
      where: { userId, workDate: toDateColumn(workDate), status: { in: ['DRAFT', 'REJECTED'] } },
      select: ENTRY_SELECT,
      orderBy: [{ id: 'asc' }],
    });
  }

  createEntry(tx: TenantTransaction, data: NewTimeEntry): Promise<TimeEntryRecordWithTask> {
    return tx.timeEntry.create({ data: { ...data, workDate: toDateColumn(data.workDate) }, select: ENTRY_WITH_TASK_SELECT });
  }

  /** The owner's edit: minutes, task, and the note. A rejected entry stays rejected until resubmitted. */
  updateEntry(tx: TenantTransaction, id: string, data: { minutes?: number; taskId?: string | null; note?: string | null }): Promise<TimeEntryRecordWithTask> {
    return tx.timeEntry.update({ where: { id }, data, select: ENTRY_WITH_TASK_SELECT });
  }

  /** Deletes one of the owner's still-open entries (draft or rejected). */
  deleteOpenEntry(tx: TenantTransaction, id: string): Promise<void> {
    return tx.timeEntry.delete({ where: { id } }).then(() => undefined);
  }

  // ------------------------------------------------- week decisions

  /**
   * The owner's submission: every DRAFT and REJECTED entry of the week becomes SUBMITTED in one
   * conditional update, so a concurrent edit that changes the status loses the race. Returns how many
   * entries moved.
   */
  async submitWeek(tx: TenantTransaction, userId: string, monday: string, submittedAt: Date): Promise<number> {
    const { count } = await tx.timeEntry.updateMany({
      where: { userId, status: { in: ['DRAFT', 'REJECTED'] }, workDate: { gte: toDateColumn(monday), lt: toDateColumn(advanceWeek(monday)) } },
      data: { status: 'SUBMITTED', submittedAt },
    });
    return count;
  }

  /**
   * A decision on the user's SUBMITTED week: moves those entries to the given status in one conditional
   * update, so two approvers cannot both win. On approval the decider and time are written; on rejection
   * they are left, and the week can be edited and resubmitted. Returns how many entries moved.
   */
  async decideWeek(
    tx: TenantTransaction,
    userId: string,
    monday: string,
    data: { status: 'APPROVED' | 'REJECTED'; approvedById?: string; approvedAt?: Date },
  ): Promise<number> {
    const { count } = await tx.timeEntry.updateMany({
      where: { userId, status: 'SUBMITTED', workDate: { gte: toDateColumn(monday), lt: toDateColumn(advanceWeek(monday)) } },
      data,
    });
    return count;
  }

  // ------------------------------------------------- pending approval

  /** SUBMITTED entries of the users in scope, the caller's own excluded, oldest first. */
  listPending(tx: TenantTransaction, users: Prisma.UserWhereInput, excludeUserId: string, limit: number, after: TimeEntryCursor | null): Promise<PendingTimeEntryRecord[]> {
    const afterClause = after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {};
    return tx.timeEntry.findMany({
      where: { status: 'SUBMITTED', userId: { not: excludeUserId }, user: users, ...afterClause },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: PENDING_SELECT,
    });
  }

  // ------------------------------------------------- utilization and worked minutes

  /**
   * The user's worked minutes for the week, as a date to minutes map. A day without an attendance day
   * (no shift, no punches) is absent, so the overrun warning does not compare against it.
   */
  async workedMinutesForWeek(tx: TenantTransaction, userId: string, monday: string): Promise<Map<string, number>> {
    const rows = await tx.attendanceDay.findMany({
      where: { userId, workDate: { gte: toDateColumn(monday), lt: toDateColumn(advanceWeek(monday)) } },
      select: { workDate: true, workedMinutes: true },
    });
    const byDate = new Map<string, number>();
    for (const row of rows) {
      byDate.set(row.workDate.toISOString().slice(0, 10), row.workedMinutes);
    }
    return byDate;
  }

  /** The live task the entry points at, or null when it is missing or archived. */
  async findLiveTask(tx: TenantTransaction, taskId: string | null): Promise<{ id: string; title: string } | null> {
    if (taskId === null) {
      return null;
    }
    const task = await tx.task.findFirst({ where: { id: taskId, deletedAt: null }, select: { id: true, title: true } });
    return task;
  }

  /** The approved minutes of the users in scope, by user and task, in the date window: the utilization report. */
  utilizationForUsers(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, from: string, to: string): Promise<{ userId: string; taskId: string | null; minutes: number }[]> {
    return tx.timeEntry.findMany({
      where: { status: 'APPROVED', user: userWhere, workDate: { gte: toDateColumn(from), lte: toDateColumn(to) } },
      select: { userId: true, taskId: true, minutes: true },
    });
  }

  // ------------------------------------------------- tenant settings

  /** The tenant's timezone, for the local "today" that bounds a new entry. */
  async tenantTimezone(tx: TenantTransaction, tenantId: string): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return tenant.timezone;
  }

  /** The user's site timezone, or null when they have no live site: the entry's local day is kept to it. */
  async siteTimezone(tx: TenantTransaction, siteId: string | null): Promise<string | null> {
    if (siteId === null) {
      return null;
    }
    const site = await tx.site.findUnique({ where: { id: siteId, deletedAt: null }, select: { timezone: true } });
    return site?.timezone ?? null;
  }

  /** The tenant's raw settings, without a lock: reads do not race a settings write. */
  async rawTenantSettings(tx: TenantTransaction, tenantId: string): Promise<Prisma.JsonValue> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { settings: true } });
    return tenant.settings;
  }

  /** NO KEY UPDATE, as in the attendance module, so inserts that reference the tenant do not wait. */
  async lockTenantSettings(tx: TenantTransaction, tenantId: string): Promise<Prisma.JsonValue> {
    const [row] = await tx.$queryRaw<{ settings: Prisma.JsonValue }[]>`
      SELECT settings FROM tenants WHERE id = ${tenantId}::uuid FOR NO KEY UPDATE`;
    return row.settings;
  }

  async updateTenantSettings(tx: TenantTransaction, tenantId: string, settings: Prisma.InputJsonObject): Promise<void> {
    await tx.tenant.update({ where: { id: tenantId }, data: { settings } });
  }

  /** Serializes one user's new time entries, so the per-day duplication checks cannot race. */
  async lockEntryOwner(tx: TenantTransaction, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'timesheet-entry:' + userId}, 0))`;
  }

  /**
   * The tenant's effective timesheets settings: the stored `timesheets` overrides, normalized against the
   * defaults and limits (docs/DECISIONS.md, "Timesheets"). Unknown, out of range, or missing values fall
   * back to the default.
   */
  timesheetSettingsOf(settings: Prisma.JsonValue | null): TimesheetSettingsView {
    const raw = (settings as { timesheets?: unknown } | null)?.timesheets;
    const overrides = typeof raw === 'object' && raw !== null ? (raw as { workLogToleranceMinutes?: unknown }).workLogToleranceMinutes : undefined;
    const value = typeof overrides === 'number' && Number.isInteger(overrides) && overrides >= TOLERANCE_LIMITS.min && overrides <= TOLERANCE_LIMITS.max ? overrides : DEFAULT_TOLERANCE_MINUTES;
    return { workLogToleranceMinutes: value };
  }
  // ------------------------------------------------- names for reports

  /** The users in a set, with the fields the pending and utilization views show. Missing ids are skipped. */
  async usersByIds(tx: TenantTransaction, userIds: readonly string[]): Promise<{ id: string; name: string; employeeCode: string | null; managerId: string | null }[]> {
    if (userIds.length === 0) {
      return [];
    }
    return tx.user.findMany({ where: { id: { in: [...userIds] } }, select: { id: true, name: true, employeeCode: true, managerId: true } });
  }

  /** The live tasks in a set, with their titles; archived or missing tasks are skipped. */
  async tasksByIds(tx: TenantTransaction, taskIds: readonly string[]): Promise<{ id: string; title: string }[]> {
    if (taskIds.length === 0) {
      return [];
    }
    return tx.task.findMany({ where: { id: { in: [...taskIds] }, deletedAt: null }, select: { id: true, title: true } });
  }
}

/** The Monday after the given Monday: the week's end, exclusive. */
function advanceWeek(monday: string): string {
  const [year, month, day] = monday.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, day + 7));
  return next.toISOString().slice(0, 10);
}
