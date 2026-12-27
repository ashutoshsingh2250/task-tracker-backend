import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { cleanName, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange, auditSnapshot } from './attendance-common.js';
import {
  formatLocalTime,
  isOvernight,
  parseLocalTime,
  shiftDurationMinutes,
  shiftTimingErrors,
  weeklyOffFor,
  type WeekdayValue,
  workingDaysFor,
} from './attendance-rules.js';
import { ShiftInUseError, ShiftNameTakenError } from './attendance.errors.js';
import { AttendanceRepository, type ShiftRecord } from './attendance.repository.js';

export interface ShiftInput {
  name?: string;
  flexWindowMinutes?: number | null;
  halfDayPercent?: number;
  startTime?: string;
  endTime?: string;
  breakMinutes?: number;
  graceMinutes?: number;
  workingDays?: WeekdayValue[];
  overtimeThresholdMinutes?: number;
}

export interface ShiftView {
  id: string;
  name: string;
  flexWindowMinutes: number | null;
  halfDayPercent: number;
  startTime: string;
  endTime: string;
  overnight: boolean;
  durationMinutes: number;
  breakMinutes: number;
  graceMinutes: number;
  workingDays: WeekdayValue[];
  overtimeThresholdMinutes: number;
  createdAt: Date;
  updatedAt: Date;
}

const SHIFT_FIELDS = ['name', 'flexWindowMinutes', 'halfDayPercent', 'startTime', 'endTime', 'breakMinutes', 'graceMinutes', 'workingDays', 'overtimeThresholdMinutes'];

/** Shifts are tenant-wide: reading needs org:read, and changing them needs attendance:configure at tenant scope. */
@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(ctx: AuthContext, query: { limit?: string; cursor?: string }): Promise<Page<ShiftView>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => toPage(await this.repo.listShifts(tx, page), page.limit, shiftView));
  }

  get(ctx: AuthContext, id: string): Promise<ShiftView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => shiftView(await this.load(tx, id)));
  }

  create(ctx: AuthContext, access: Access, input: ShiftInput & { name: string; startTime: string; endTime: string; workingDays: WeekdayValue[] }, meta: RequestMeta): Promise<ShiftView> {
    this.scope.assertAtTenant(access, 'attendance:configure', 'Creating a shift');
    const name = cleanName(input.name);
    const timing = checkTiming(toMinute(input.startTime), toMinute(input.endTime), input.breakMinutes ?? 0, input.flexWindowMinutes ?? null, input.halfDayPercent ?? 50);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      if (await this.repo.shiftNameTaken(tx, name)) {
        throw new ShiftNameTakenError();
      }
      const shift = shiftView(
        await this.repo.createShift(tx, {
          tenantId: ctx.tenantId,
          name,
          ...timing,
          graceMinutes: input.graceMinutes ?? 0,
          overtimeThresholdMinutes: input.overtimeThresholdMinutes ?? 0,
          weeklyOff: weeklyOffFor(input.workingDays),
        }),
      );
      await auditAttendanceChange(tx, ctx, meta, { action: 'shift.created', entityType: 'Shift', entityId: shift.id, after: auditSnapshot(shift) });
      return shift;
    });
  }

  /** Changes apply to dates not yet evaluated. The merged times and break are checked again. */
  update(ctx: AuthContext, access: Access, id: string, input: ShiftInput, meta: RequestMeta): Promise<ShiftView> {
    this.scope.assertAtTenant(access, 'attendance:configure', 'Changing a shift');
    requireSomeField(input, SHIFT_FIELDS);
    const name = input.name === undefined ? undefined : cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const current = await this.load(tx, id);
      const timing = checkTiming(
        input.startTime === undefined ? current.startMinute : toMinute(input.startTime),
        input.endTime === undefined ? current.endMinute : toMinute(input.endTime),
        input.breakMinutes ?? current.breakMinutes,
        input.flexWindowMinutes === undefined ? current.flexWindowMinutes : input.flexWindowMinutes,
        input.halfDayPercent ?? current.halfDayPercent,
      );
      if (name !== undefined && (await this.repo.shiftNameTaken(tx, name, id))) {
        throw new ShiftNameTakenError();
      }
      const after = shiftView(
        await this.repo.updateShift(tx, id, {
          name,
          ...timing,
          graceMinutes: input.graceMinutes,
          overtimeThresholdMinutes: input.overtimeThresholdMinutes,
          weeklyOff: input.workingDays ? weeklyOffFor(input.workingDays) : undefined,
        }),
      );
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'shift.updated',
        entityType: 'Shift',
        entityId: id,
        before: auditSnapshot(shiftView(current)),
        after: auditSnapshot(after),
      });
      return after;
    });
  }

  /** Deactivates (sets deletedAt). Refused while any assignment of the shift is current or in the future. */
  deactivate(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    this.scope.assertAtTenant(access, 'attendance:configure', 'Deactivating a shift');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const before = shiftView(await this.load(tx, id));
      await this.repo.lockShift(tx, id, 'update');
      const now = this.clock.now();
      const live = await this.repo.countLiveAssignments(tx, id, now);
      if (live > 0) {
        throw new ShiftInUseError(live);
      }
      await this.repo.deactivateShift(tx, id, now);
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'shift.deactivated',
        entityType: 'Shift',
        entityId: id,
        before: auditSnapshot(before),
        after: { ...auditSnapshot(before), deletedAt: now.toISOString() },
      });
    });
  }

  private async load(tx: TenantTransaction, id: string): Promise<ShiftRecord> {
    const shift = await this.repo.findShift(tx, id);
    if (!shift) {
      throw new NotFoundError('Shift');
    }
    return shift;
  }
}

/** The DTO has checked the format already. */
function toMinute(time: string): number {
  return parseLocalTime(time)!;
}

function checkTiming(startMinute: number, endMinute: number, breakMinutes: number, flexWindowMinutes: number | null, halfDayPercent: number) {
  if (flexWindowMinutes !== null && startMinute + flexWindowMinutes >= 1440) {
    throw new RequestValidationError([{ field: 'flexWindowMinutes', messages: ['The latest start must be on the same local date.'] }]);
  }
  const errors = shiftTimingErrors({ startMinute, endMinute, breakMinutes });
  if (errors.length > 0) {
    throw new RequestValidationError(errors.map(({ field, message }) => ({ field, messages: [message] })));
  }
  return { startMinute, endMinute, breakMinutes, flexWindowMinutes, halfDayPercent };
}

export function shiftView(shift: ShiftRecord): ShiftView {
  return {
    id: shift.id,
    name: shift.name,
    flexWindowMinutes: shift.flexWindowMinutes,
    halfDayPercent: shift.halfDayPercent,
    startTime: formatLocalTime(shift.startMinute),
    endTime: formatLocalTime(shift.endMinute),
    overnight: isOvernight(shift.startMinute, shift.endMinute),
    durationMinutes: shiftDurationMinutes(shift.startMinute, shift.endMinute),
    breakMinutes: shift.breakMinutes,
    graceMinutes: shift.graceMinutes,
    workingDays: workingDaysFor(shift.weeklyOff),
    overtimeThresholdMinutes: shift.overtimeThresholdMinutes,
    createdAt: shift.createdAt,
    updatedAt: shift.updatedAt,
  };
}
