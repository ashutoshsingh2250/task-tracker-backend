import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toKeyedPage } from '../common/pagination.js';
import { localDate } from '../common/timezone.js';
import type { Prisma } from '../generated/prisma/client.js';
import { invalidField, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, PermissionDeniedError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange, auditAttendanceChanges, auditSnapshot } from './attendance-common.js';
import { fromDateColumn, isCalendarDate, toDateColumn } from './attendance-rules.js';
import { AssigneesOutOfScopeError, ShiftAssignmentOverlapError, ShiftAssignmentStartedError } from './attendance.errors.js';
import { type AssignmentRecord, AttendanceRepository, type LockedUser, type OverlapRow } from './attendance.repository.js';
import { RecomputeRequests } from './recompute-requests.service.js';

export interface AssignmentView {
  id: string;
  userId: string;
  shiftId: string;
  effectiveFrom: string;
  effectiveTo: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface AssignmentRequest {
  userIds: string[];
  shiftId: string;
  effectiveFrom: string;
  effectiveTo?: string | null;
  /** The request field that names the users, for errors. */
  usersField: 'userId' | 'userIds';
}

/** Bulk assignment writes up to 500 rows and 500 audit rows in one transaction. */
const BULK_TIMEOUT_MS = 30_000;

/**
 * One shift per person per date. Writers lock the users' rows (in id order) before checking for overlaps,
 * so two requests for the same person are checked one after the other.
 */
@Injectable()
export class ShiftAssignmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    private readonly recompute: RecomputeRequests,
  ) {}

  /** Assignments of the users the actor reaches with attendance:read, ordered by start date. */
  list(
    ctx: AuthContext,
    access: Access,
    query: { limit?: string; cursor?: string; userId?: string; shiftId?: string; activeOn?: string },
  ): Promise<Page<AssignmentView>> {
    const page = pageRequest(query);
    if (page.after && !isCalendarDate(page.after.name)) {
      throw invalidField('cursor', 'Use the nextCursor from the previous page.');
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const users = await this.scope.userWhere(tx, access, 'attendance:read');
      const filters: Prisma.ShiftAssignmentWhereInput[] = [{ user: users }];
      if (query.userId) {
        filters.push({ userId: query.userId });
      }
      if (query.shiftId) {
        filters.push({ shiftId: query.shiftId });
      }
      if (query.activeOn) {
        const day = toDateColumn(query.activeOn);
        filters.push({ startDate: { lte: day }, OR: [{ endDate: null }, { endDate: { gte: day } }] });
      }
      const rows = await this.repo.listAssignments(tx, { AND: filters }, page);
      return toKeyedPage(rows, page.limit, (row) => fromDateColumn(row.startDate), assignmentView);
    });
  }

  async create(
    ctx: AuthContext,
    access: Access,
    input: { userId: string; shiftId: string; effectiveFrom: string; effectiveTo?: string | null },
    meta: RequestMeta,
  ): Promise<AssignmentView> {
    const [created] = await this.assign(ctx, access, { ...input, userIds: [input.userId], usersField: 'userId' }, meta);
    return created;
  }

  /** All users get the assignment, or none: any unknown user, user out of scope, or overlap fails the whole request. */
  bulk(
    ctx: AuthContext,
    access: Access,
    input: { userIds: string[]; shiftId: string; effectiveFrom: string; effectiveTo?: string | null },
    meta: RequestMeta,
  ): Promise<AssignmentView[]> {
    return this.assign(ctx, access, { ...input, usersField: 'userIds' }, meta);
  }

  /**
   * Changes the dates. A date before today (at the user's site) cannot change, so recorded attendance keeps
   * its shift; to end an assignment that has started, set effectiveTo to today or later.
   */
  update(
    ctx: AuthContext,
    access: Access,
    id: string,
    input: { effectiveFrom?: string; effectiveTo?: string | null },
    meta: RequestMeta,
  ): Promise<AssignmentView> {
    requireSomeField(input, ['effectiveFrom', 'effectiveTo']);
    return this.withRecompute(ctx.tenantId, async (tx, request) => {
      const { record: before, user } = await this.lockAssignment(tx, access, id);
      const today = localDate(this.clock.now(), user.timezone);
      const from = input.effectiveFrom ?? fromDateColumn(before.startDate);
      const to = input.effectiveTo === undefined ? dateOrNull(before.endDate) : input.effectiveTo;
      const currentFrom = fromDateColumn(before.startDate);
      const currentTo = dateOrNull(before.endDate);
      if (from !== currentFrom && (from < today || currentFrom < today)) {
        throw invalidField('effectiveFrom', 'A start date before today cannot change.');
      }
      if (to !== currentTo && ((to !== null && to < today) || (currentTo !== null && currentTo < today))) {
        throw invalidField('effectiveTo', 'An end date before today cannot change.');
      }
      checkRange(from, to);
      const overlaps = await this.repo.findOverlaps(tx, [before.userId], toDateColumn(from), to ? toDateColumn(to) : null, id);
      if (overlaps.length > 0) {
        throw new ShiftAssignmentOverlapError(overlaps.map(conflictView));
      }
      const after = assignmentView(
        await this.repo.updateAssignment(tx, id, { startDate: toDateColumn(from), endDate: to ? toDateColumn(to) : null }),
      );
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'shift_assignment.updated',
        entityType: 'ShiftAssignment',
        entityId: id,
        before: auditSnapshot(assignmentView(before)),
        after: auditSnapshot(after),
      });
      // Both the dates the assignment covered and those it covers now.
      await request(before.userId, minDate(from, currentFrom), maxDate(to ?? OPEN_END, currentTo ?? OPEN_END), 'shift_assignment.updated');
      return after;
    });
  }

  /** Removes an assignment that has not started yet. One that has started is ended with effectiveTo instead. */
  async remove(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    await this.withRecompute(ctx.tenantId, async (tx, request) => {
      const { record, user } = await this.lockAssignment(tx, access, id);
      if (fromDateColumn(record.startDate) <= localDate(this.clock.now(), user.timezone)) {
        throw new ShiftAssignmentStartedError();
      }
      await this.repo.deleteAssignment(tx, id);
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'shift_assignment.deleted',
        entityType: 'ShiftAssignment',
        entityId: id,
        before: auditSnapshot(assignmentView(record)),
      });
      await request(record.userId, fromDateColumn(record.startDate), dateOrNull(record.endDate) ?? OPEN_END, 'shift_assignment.deleted');
    });
  }

  /**
   * Runs the change in a tenant transaction that also stores a recompute request for each user's affected
   * dates, then nudges the worker after the commit. Requests are clipped to dates that can still change.
   */
  private async withRecompute<T>(
    tenantId: string,
    run: (tx: TenantTransaction, request: (userId: string, from: string, to: string, reason: string) => Promise<void>) => Promise<T>,
    options?: { timeout: number },
  ): Promise<T> {
    let requested = false;
    const result = await this.prisma.withTenant(
      tenantId,
      (tx) =>
        run(tx, async (userId, from, to, reason) => {
          requested = (await this.recompute.recomputeRange(tx, tenantId, userId, from, to, reason)) || requested;
        }),
      options,
    );
    if (requested) {
      await this.recompute.nudge(tenantId);
    }
    return result;
  }

  /** Profile and import writes run inside the caller's tenant transaction. */
  async assignProfiles(tx: TenantTransaction, ctx: AuthContext, access: Access, meta: RequestMeta,
    changes: { userId: string; shiftId: string; effectiveFrom: string }[], editing = false) {
    if (!changes.length) return;
    if (!access.has('attendance:configure')) throw new PermissionDeniedError('You cannot assign shifts.');
    const ids = changes.map(change => change.userId);
    for (const id of [...new Set(changes.map(change => change.shiftId))].sort()) {
      if (!await this.repo.lockShift(tx, id, 'share')) throw invalidField('shiftId', 'Choose an active shift.');
    }
    const users = new Map((await this.repo.lockUsers(tx, ids)).map(user => [user.id, user]));
    const allowed = await this.scope.usersInScope(tx, access, 'attendance:configure', ids);
    const outside = ids.filter(id => !allowed.has(id));
    if (outside.length) throw new AssigneesOutOfScopeError(outside);
    const rows = [];
    for (const { userId, shiftId, effectiveFrom } of changes) {
      const user = users.get(userId);
      if (!user || user.status === 'DEACTIVATED') throw invalidField('shiftId', 'Choose an active or invited person.');
      if (!isCalendarDate(effectiveFrom)) throw invalidField('effectiveFrom', 'Enter a valid work date.');
      const startDate = toDateColumn(effectiveFrom);
      let endDate: Date | null = null;
      if (editing) {
        const today = localDate(this.clock.now(), user.timezone);
        if (effectiveFrom < today) throw invalidField('effectiveFrom', 'Choose today or a future work date.');
        const [next] = await this.repo.findOverlaps(tx, [userId], startDate, null);
        if (next) {
          if (next.startDate <= startDate && next.shiftId === shiftId) continue;
          if (next.startDate.getTime() === startDate.getTime() || (next.startDate < startDate && effectiveFrom === today)) {
            throw new ShiftAssignmentOverlapError([conflictView(next)]);
          }
          if (next.startDate < startDate) {
            // Split the current period, preserving its original end and later schedules.
            endDate = next.endDate;
            const before = assignmentView((await this.repo.findAssignment(tx, next.id))!);
            const after = assignmentView(await this.repo.updateAssignment(tx, next.id, {
              startDate: next.startDate, endDate: new Date(startDate.getTime() - 86400000),
            }));
            await auditAttendanceChange(tx, ctx, meta, {
              action: 'shift_assignment.updated', entityType: 'ShiftAssignment', entityId: next.id,
              before: auditSnapshot(before), after: auditSnapshot(after),
            });
          } else endDate = new Date(next.startDate.getTime() - 86400000);
        }
        await this.recompute.recomputeRange(tx, ctx.tenantId, userId, effectiveFrom, dateOrNull(endDate) ?? OPEN_END, 'shift_assignment.created');
      }
      rows.push({ id: randomUUID(), tenantId: ctx.tenantId, userId, shiftId, startDate, endDate });
    }
    if (!rows.length) return;
    await this.repo.createAssignments(tx, rows);
    const created = await this.repo.findAssignments(tx, rows.map(row => row.id));
    await auditAttendanceChanges(tx, ctx, meta, created.map(record => ({
      action: 'shift_assignment.created', entityType: 'ShiftAssignment' as const,
      entityId: record.id, after: auditSnapshot(assignmentView(record)),
    })));
  }

  async peopleFilter(tx: TenantTransaction, access: Access, filter: string): Promise<Prisma.UserWhereInput> {
    if (!access.has('attendance:read')) throw new PermissionDeniedError('You cannot view shift assignments.');
    const scope = await this.scope.userWhere(tx, access, 'attendance:read');
    const unassigned = filter.toLowerCase() === 'unassigned';
    const rows = await this.repo.currentShifts(tx, null, this.clock.now(), unassigned ? undefined : filter);
    const ids = rows.map(row => row.userId);
    return { AND: [scope, { id: unassigned ? { notIn: ids } : { in: ids } }] };
  }

  async currentForPeople(tx: TenantTransaction, access: Access, ids: string[]) {
    const result = new Map<string, { id: string; name: string; startMinute: number; endMinute: number } | null>();
    if (!access.has('attendance:read') || !ids.length) return result;
    const allowed = await this.scope.usersInScope(tx, access, 'attendance:read', ids);
    for (const id of allowed) result.set(id, null);
    if (!allowed.size) return result;
    const rows = await this.repo.currentShifts(tx, [...allowed], this.clock.now());
    for (const { userId, ...shift } of rows) result.set(userId, shift);
    return result;
  }

  private assign(ctx: AuthContext, access: Access, request: AssignmentRequest, meta: RequestMeta): Promise<AssignmentView[]> {
    const to = request.effectiveTo ?? null;
    checkRange(request.effectiveFrom, to);
    const field = request.usersField;
    return this.withRecompute(
      ctx.tenantId,
      async (tx, recompute) => {
        if (!(await this.repo.lockShift(tx, request.shiftId, 'share'))) {
          throw invalidField('shiftId', 'Choose an active shift.');
        }
        const locked = new Map((await this.repo.lockUsers(tx, request.userIds)).map((user) => [user.id, user]));
        const unknown = request.userIds.filter((userId) => !locked.has(userId));
        if (unknown.length > 0) {
          if (field === 'userId') {
            throw new NotFoundError('User');
          }
          throw invalidField(field, `These users do not exist: ${unknown.join(', ')}.`);
        }
        const deactivated = request.userIds.filter((userId) => locked.get(userId)!.status === 'DEACTIVATED');
        if (deactivated.length > 0) {
          throw invalidField(field, `Choose active or invited users. Deactivated: ${deactivated.join(', ')}.`);
        }
        const inScope = await this.scope.usersInScope(tx, access, 'attendance:configure', request.userIds);
        const outside = request.userIds.filter((userId) => !inScope.has(userId));
        if (outside.length > 0) {
          throw new AssigneesOutOfScopeError(outside);
        }
        const from = toDateColumn(request.effectiveFrom);
        const end = to ? toDateColumn(to) : null;
        const overlaps = await this.repo.findOverlaps(tx, request.userIds, from, end);
        if (overlaps.length > 0) {
          throw new ShiftAssignmentOverlapError(overlaps.map(conflictView));
        }
        const rows = request.userIds.map((userId) => ({
          id: randomUUID(),
          tenantId: ctx.tenantId,
          userId,
          shiftId: request.shiftId,
          startDate: from,
          endDate: end,
        }));
        await this.repo.createAssignments(tx, rows);
        const created = (await this.repo.findAssignments(tx, rows.map((row) => row.id))).map(assignmentView);
        await auditAttendanceChanges(
          tx,
          ctx,
          meta,
          created.map((assignment) => ({
            action: 'shift_assignment.created',
            entityType: 'ShiftAssignment' as const,
            entityId: assignment.id,
            after: { ...auditSnapshot(assignment), ...(field === 'userIds' ? { bulk: true, bulkSize: rows.length } : {}) },
          })),
        );
        for (const userId of request.userIds) {
          await recompute(userId, request.effectiveFrom, to ?? OPEN_END, 'shift_assignment.created');
        }
        return created;
      },
      { timeout: BULK_TIMEOUT_MS },
    );
  }

  /** Loads the assignment, checks scope over its user, and locks the user so overlap checks are serialized. */
  private async lockAssignment(tx: TenantTransaction, access: Access, id: string): Promise<{ record: AssignmentRecord; user: LockedUser }> {
    const found = await this.repo.findAssignment(tx, id);
    if (!found) {
      throw new NotFoundError('Shift assignment');
    }
    await this.scope.assertUser(tx, access, 'attendance:configure', found.userId);
    const [user] = await this.repo.lockUsers(tx, [found.userId]);
    const record = await this.repo.findAssignment(tx, id);
    if (!record || !user) {
      throw new NotFoundError('Shift assignment');
    }
    return { record, user };
  }
}

/** An open-ended assignment, as a date range end; RecomputeRequests clips it. */
const OPEN_END = '9999-12-31';
const minDate = (a: string, b: string) => (a < b ? a : b);
const maxDate = (a: string, b: string) => (a > b ? a : b);

function checkRange(from: string, to: string | null): void {
  if (to !== null && to < from) {
    throw invalidField('effectiveTo', 'Must be on or after effectiveFrom.');
  }
}

function dateOrNull(value: Date | null): string | null {
  return value ? fromDateColumn(value) : null;
}

function conflictView(row: OverlapRow) {
  return {
    userId: row.userId,
    assignmentId: row.id,
    shiftId: row.shiftId,
    effectiveFrom: fromDateColumn(row.startDate),
    effectiveTo: dateOrNull(row.endDate),
  };
}

function assignmentView(record: AssignmentRecord): AssignmentView {
  return {
    id: record.id,
    userId: record.userId,
    shiftId: record.shiftId,
    effectiveFrom: fromDateColumn(record.startDate),
    effectiveTo: dateOrNull(record.endDate),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}
