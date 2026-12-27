import { addDays, localDate, localMinuteOfDay, weekdayOf, zonedInstant } from '../common/timezone.js';
import { isOvernight, shiftDurationMinutes, type WeekdayValue } from './attendance-rules.js';

/**
 * Attendance day rules (PROJECT_SPEC.md Section 8.3.3) as pure functions. The worker stores what
 * computeAttendanceDay returns; the punch endpoint returns it without storing.
 */

export type AttendanceStatusValue = 'PRESENT' | 'ABSENT' | 'LEAVE' | 'HOLIDAY' | 'WEEKOFF' | 'INCOMPLETE' | 'HALF_DAY' | 'REGULARIZATION_PENDING';

/** The shift timing a day is computed with. Stored on the day, so later shift edits do not change it. */
export interface ShiftTiming {
  shiftId: string;
  flexWindowMinutes?: number | null;
  halfDayPercent?: number;
  startMinute: number;
  endMinute: number;
  breakMinutes: number;
  graceMinutes: number;
  overtimeThresholdMinutes: number;
  weeklyOff: WeekdayValue[];
}

export interface DayPunch {
  type: 'IN' | 'OUT';
  /** When the person checked in or out: the server time of a device punch, the approved time of a regularization. */
  occurredAt: Date;
}

/** A counted punch of a date as stored, before regularizations are applied. */
export interface StoredDayPunch extends DayPunch {
  source: string;
  regularizationRequestId: string | null;
  /** A regularization punch whose request a later approved request replaced. */
  superseded: boolean;
  createdAt: Date;
}

/**
 * The punches a day is computed from. With an approved regularization in force on the date (not superseded
 * by a later one), only its punches count; the device punches and earlier corrections are kept but no longer
 * count. Without, all counted device punches. Normally one request is in force; if there were more, the
 * latest by approval (when its punches were created) wins.
 */
export function effectiveDayPunches<T extends StoredDayPunch>(punches: readonly T[]): T[] {
  const regularizations = punches.filter((punch) => punch.regularizationRequestId !== null && !punch.superseded);
  if (regularizations.length === 0) {
    return punches.filter((punch) => punch.regularizationRequestId === null);
  }
  const latest = regularizations.reduce((a, b) =>
    b.createdAt.getTime() > a.createdAt.getTime() || (b.createdAt.getTime() === a.createdAt.getTime() && b.regularizationRequestId! > a.regularizationRequestId!) ? b : a,
  );
  return regularizations.filter((punch) => punch.regularizationRequestId === latest.regularizationRequestId);
}

export type AttendanceReviewFlagValue = 'WORKED_ON_LEAVE' | 'WORKED_ON_HOLIDAY' | 'WORKED_ON_WEEKOFF' | 'PUNCH_REJECTED_ON_REVIEW';

export interface DayInput {
  workDate: string;
  timezone: string;
  /** Counted punches (ACCEPTED or FLAGGED) of the day, any order. */
  punches: readonly DayPunch[];
  shift: ShiftTiming | null;
  /** A tenant-wide holiday, or one of the user's site. */
  holiday: boolean;
  /** Approved full-day leave covers the date (fullDayLeaveCovers). */
  onLeave: boolean;
  /** The day is past dayCloseAt. */
  closed: boolean;
  /** The user counted as active on the date (activeOnDate). */
  active: boolean;
  /** The user has an open (PENDING) regularization request for the date. */
  regularizationPending: boolean;
  /** A reviewer rejected one of the device punches the day is computed from (none while a correction is in force). */
  rejectedOnReview: boolean;
}

export interface DayResult {
  status: AttendanceStatusValue;
  /**
   * Whether the day is stored. A day with punches or an open regularization request always is. A day
   * without is stored only once closed, for a user active on the date with a shift: as LEAVE, HOLIDAY,
   * WEEKOFF, or ABSENT.
   */
  record: boolean;
  reviewFlags: AttendanceReviewFlagValue[];
  firstIn: Date | null;
  lastOut: Date | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyOutMinutes: number;
  overtimeMinutes: number;
  breakMinutes: number;
}

/** An approved leave request's dates, as YYYY-MM-DD. */
export interface ApprovedLeave {
  startDate: string;
  endDate: string;
  startDayPart: 'FULL' | 'FIRST_HALF' | 'SECOND_HALF';
  endDayPart: 'FULL' | 'FIRST_HALF' | 'SECOND_HALF';
}

/** An early check-in up to this long before a shift starts belongs to that shift, not to an overnight one ending. */
export const EARLY_CHECK_IN_MINUTES = 120;

const minutesBetween = (from: Date, to: Date) => Math.max(0, Math.floor((to.getTime() - from.getTime()) / 60_000));

/**
 * The work date a check-in counts toward: the local date, unless it falls inside the previous day's
 * overnight shift, which belongs to the date it started (Section 8.3.3). A check-in close before today's
 * shift starts stays on today. A check-out counts toward its check-in's date.
 */
export function workDateForCheckIn(at: Date, timezone: string, shiftOn: (date: string) => ShiftTiming | null): string {
  const today = localDate(at, timezone);
  const minute = localMinuteOfDay(at, timezone);
  const previous = shiftOn(addDays(today, -1));
  if (!previous || previous.flexWindowMinutes != null || !isOvernight(previous.startMinute, previous.endMinute) || minute >= previous.endMinute) {
    return today;
  }
  const current = shiftOn(today);
  if (current && current.startMinute > minute && current.startMinute - minute <= EARLY_CHECK_IN_MINUTES) {
    return today;
  }
  return addDays(today, -1);
}

/** The shift's start and end instants on a work date. */
export function shiftWindow(workDate: string, timezone: string, shift: ShiftTiming): { start: Date; end: Date; netMinutes: number } {
  const start = zonedInstant(workDate, shift.startMinute, timezone);
  const duration = shiftDurationMinutes(shift.startMinute, shift.endMinute);
  return { start, end: new Date(start.getTime() + duration * 60_000), netMinutes: duration - shift.breakMinutes };
}

/**
 * When a work date closes: the later of the next local midnight and the shift end plus the buffer. An
 * overnight shift ends on the next calendar day, so its date closes then. After close, an open check-in
 * stays INCOMPLETE and a new check-in starts a new session.
 */
export function dayCloseAt(workDate: string, timezone: string, shift: ShiftTiming | null, bufferMinutes: number, firstIn?: Date | null): Date {
  if (shift?.flexWindowMinutes != null && firstIn) {
    return new Date(firstIn.getTime() + 16 * 60 * 60_000);
  }
  const midnight = zonedInstant(addDays(workDate, 1), 0, timezone);
  if (!shift || shift.flexWindowMinutes != null) {
    return midnight;
  }
  const end = shiftWindow(workDate, timezone, shift).end.getTime() + bufferMinutes * 60_000;
  return new Date(Math.max(midnight.getTime(), end));
}

/**
 * When a work date is finalized: once it is older than the regularization window, that is at local
 * midnight starting day workDate + window + 1, and never before it closes.
 */
export function dayFinalizesAt(workDate: string, timezone: string, closesAt: Date, regularizationWindowDays: number): Date {
  const windowEnd = zonedInstant(addDays(workDate, regularizationWindowDays + 1), 0, timezone);
  return new Date(Math.max(windowEnd.getTime(), closesAt.getTime()));
}

/** An active period as site-local dates: the date it started, and the date it ended (null while open). */
export interface ActivePeriodDates {
  startedOn: string;
  endedOn: string | null;
}

/**
 * Whether a user counts as active on a date: some period started on or before the date and ended after it,
 * or is still open. The date a period ends on no longer counts. A user who never became active has none.
 */
export function activeOnDate(periods: readonly ActivePeriodDates[], date: string): boolean {
  return periods.some((period) => period.startedOn <= date && (period.endedOn === null || period.endedOn > date));
}

/**
 * Whether approved leave covers the whole date. Days between the start and end are full; the start and
 * end dates are full only with a FULL day part. Half days are deliverable 10's.
 */
export function fullDayLeaveCovers(leave: ApprovedLeave, date: string): boolean {
  if (date < leave.startDate || date > leave.endDate) {
    return false;
  }
  if (date === leave.startDate && leave.startDayPart !== 'FULL') {
    return false;
  }
  return date !== leave.endDate || leave.endDayPart === 'FULL';
}

/**
 * Pairs each check-in with the next check-out. Worked time is the paired time less whatever part of the
 * shift's break was not taken as a punched-out gap. Late counts from the shift start once past the grace
 * period; early out counts only when the day is closed. Overtime is worked time beyond the shift's net
 * length plus its threshold. A day whose check-outs have no check-in (its check-in was rejected on review)
 * is INCOMPLETE, like an open one.
 */
export function computeAttendanceDay(input: DayInput): DayResult {
  const punches = [...input.punches].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  let openSince: Date | null = null;
  let lastPairEnd: Date | null = null;
  let firstIn: Date | null = null;
  let lastOut: Date | null = null;
  let pairedMs = 0;
  let breakMs = 0;
  for (const punch of punches) {
    if (punch.type === 'IN' && !openSince) {
      openSince = punch.occurredAt;
      firstIn ??= punch.occurredAt;
      if (lastPairEnd) {
        breakMs += punch.occurredAt.getTime() - lastPairEnd.getTime();
      }
    } else if (punch.type === 'OUT' && openSince) {
      pairedMs += punch.occurredAt.getTime() - openSince.getTime();
      lastOut = lastPairEnd = punch.occurredAt;
      openSince = null;
    }
  }
  const breakMinutes = Math.floor(breakMs / 60_000);
  const shift = input.shift;
  const untakenBreak = shift ? Math.max(0, shift.breakMinutes - breakMinutes) : 0;
  const workedMinutes = Math.max(0, Math.floor(pairedMs / 60_000) - untakenBreak);
  const open = openSince !== null;

  let lateMinutes = 0;
  let earlyOutMinutes = 0;
  let overtimeMinutes = 0;
  let netMinutes: number | null = null;
  if (shift && firstIn) {
    const window = shiftWindow(input.workDate, input.timezone, shift);
    netMinutes = window.netMinutes;
    const flex = shift.flexWindowMinutes;
    const latest = flex ? zonedInstant(input.workDate, shift.startMinute + flex, input.timezone) : window.start;
    const late = flex === 0 ? 0 : minutesBetween(latest, firstIn);
    lateMinutes = late > shift.graceMinutes ? late : 0;
    if (!open && lastOut) {
      earlyOutMinutes = flex == null ? minutesBetween(lastOut, window.end) : Math.max(0, netMinutes - workedMinutes);
    }
    overtimeMinutes = Math.max(0, workedMinutes - window.netMinutes - shift.overtimeThresholdMinutes);
  }

  const hasPunches = punches.length > 0;
  const { status, record } = dayStatus(input, { hasPunches, open: open || firstIn === null, workedMinutes, netMinutes });
  return {
    status,
    record,
    reviewFlags: reviewFlags(input, hasPunches),
    firstIn,
    lastOut,
    workedMinutes,
    lateMinutes,
    earlyOutMinutes,
    overtimeMinutes,
    breakMinutes,
  };
}

/**
 * Precedence (docs/DECISIONS.md, "Attendance day precedence" and "Regularization requests and approval"):
 * an open regularization request gives REGULARIZATION_PENDING, recorded like any other day (so closing the
 * request never leaves a row the rules would not write); otherwise approved full-day
 * leave gives LEAVE; otherwise a holiday HOLIDAY; otherwise a non-working weekday WEEKOFF; otherwise
 * punches give INCOMPLETE, HALF_DAY, or PRESENT; otherwise ABSENT. Punches on a leave, holiday, or week-off
 * day win over it, and the day is flagged for review (reviewFlags). A day without punches is recorded only
 * when closed, for a user active on the date with a shift.
 */
function dayStatus(
  input: DayInput,
  day: { hasPunches: boolean; open: boolean; workedMinutes: number; netMinutes: number | null },
): { status: AttendanceStatusValue; record: boolean } {
  const recordable = day.hasPunches || (input.closed && input.active && input.shift !== null);
  if (input.regularizationPending) {
    return { status: 'REGULARIZATION_PENDING', record: recordable };
  }
  const dayOff: AttendanceStatusValue | null = input.onLeave ? 'LEAVE' : input.holiday ? 'HOLIDAY' : weekOff(input) ? 'WEEKOFF' : null;
  if (day.hasPunches) {
    const worked = day.open ? 'INCOMPLETE' : day.netMinutes !== null && day.workedMinutes * 100 < day.netMinutes * (input.shift?.halfDayPercent ?? 50) ? 'HALF_DAY' : 'PRESENT';
    return { status: worked, record: recordable };
  }
  return { status: dayOff ?? 'ABSENT', record: recordable };
}

const weekOff = (input: DayInput) => input.shift?.weeklyOff.includes(weekdayOf(input.workDate)) ?? false;

function reviewFlags(input: DayInput, hasPunches: boolean): AttendanceReviewFlagValue[] {
  const flags: AttendanceReviewFlagValue[] = [];
  if (hasPunches && input.onLeave) {
    flags.push('WORKED_ON_LEAVE');
  }
  if (hasPunches && input.holiday) {
    flags.push('WORKED_ON_HOLIDAY');
  }
  if (hasPunches && weekOff(input)) {
    flags.push('WORKED_ON_WEEKOFF');
  }
  if (input.rejectedOnReview) {
    flags.push('PUNCH_REJECTED_ON_REVIEW');
  }
  return flags;
}
