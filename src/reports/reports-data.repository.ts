/**
 * Prisma access for the standard reports (PROJECT_SPEC.md Section 8.8). Every method runs inside
 * withTenant; RLS keeps it in the tenant, and the caller passes the user filter resolved from the
 * actor's reports:read reach, so a report never reaches past their scope.
 */
import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import { toDateColumn } from '../attendance/attendance-rules.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

@Injectable()
export class ReportsDataRepository {
  /** The tenant's timezone, so report dates and times render the way the tenant's days do. */
  async tenantTimezone(tx: TenantTransaction, tenantId: string): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return tenant.timezone;
  }

  /** Display names and codes of the users a report covers, keyed by user id. */
  async userNames(tx: TenantTransaction, userWhere: Prisma.UserWhereInput): Promise<Map<string, { name: string; employeeCode: string | null }>> {
    const users = await tx.user.findMany({ where: userWhere, select: { id: true, name: true, employeeCode: true } });
    return new Map(users.map((user) => [user.id, { name: user.name, employeeCode: user.employeeCode }]));
  }

  /** Stored attendance days of the covered users in the window, one row per person-day. */
  attendanceDays(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, from: string, to: string) {
    return tx.attendanceDay.findMany({
      where: { user: userWhere, workDate: { gte: toDateColumn(from), lte: toDateColumn(to) } },
      orderBy: [{ workDate: 'asc' }, { userId: 'asc' }],
    });
  }

  /** Leave balances of the covered users for a year, with the leave type's name. */
  leaveBalances(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, year: number) {
    return tx.leaveBalance.findMany({
      where: { user: userWhere, year },
      select: { userId: true, year: true, balanceDays: true, usedDays: true, leaveType: { select: { name: true } } },
      orderBy: [{ userId: 'asc' }, { leaveTypeId: 'asc' }],
    });
  }

  /** Tasks of the covered users: completion counts (completed in the window) and the live open ones. */
  taskCompletion(tx: TenantTransaction, userWhere: Prisma.UserWhereInput) {
    return tx.task.findMany({
      where: { deletedAt: null, assignee: userWhere },
      select: { assigneeId: true, completedAt: true, status: { select: { category: true } } },
    });
  }

  /** Overdue tasks of the covered users: live, not-DONE, due before now, soonest first. */
  overdueTasks(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, now: Date) {
    return tx.task.findMany({
      where: { deletedAt: null, assignee: userWhere, dueAt: { lt: now }, status: { category: { not: 'DONE' } } },
      select: { id: true, title: true, priority: true, dueAt: true, assigneeId: true },
      orderBy: [{ dueAt: 'asc' }],
    });
  }

  /** The approved minutes of the covered users by user and task in the window: the utilization report. */
  utilization(tx: TenantTransaction, userWhere: Prisma.UserWhereInput, from: string, to: string) {
    return tx.timeEntry.findMany({
      where: { status: 'APPROVED', user: userWhere, workDate: { gte: toDateColumn(from), lte: toDateColumn(to) } },
      select: { userId: true, taskId: true, minutes: true, task: { select: { id: true, title: true } } },
    });
  }
}