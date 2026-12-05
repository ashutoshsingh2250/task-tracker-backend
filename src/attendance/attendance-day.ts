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
  startMinute: number;
  endMinute: number;
  breakMinutes: number;
  graceMinutes: number;
  overtimeThresholdMinutes: number;
  weeklyOff: WeekdayValue[];
}

export interface DayPunch {
  type: 'IN' | 'OUT';
  serverTime: Date;
}

export interface DayInput {
  workDate: string;
  timezone: string;
  /** Counted punches (ACCEPTED or FLAGGED) of the day, any order. */
  punches: readonly DayPunch[];
  shift: ShiftTiming | null;
  holiday: boolean;
  onLeave: boolean;
  regularizationPending: boolean;
}

export interface DayResult {
  status: AttendanceStatusValue;
  firstIn: Date | null;
  lastOut: Date | null;
  workedMinutes: number;
  lateMinutes: number;
  earlyOutMinutes: number;
  overtimeMinutes: number;
  breakMinutes: number;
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
  if (!previous || !isOvernight(previous.startMinute, previous.endMinute) || minute >= previous.endMinute) {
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
 * Pairs each check-in with the next check-out. Worked time is the paired time less whatever part of the
 * shift's break was not taken as a punched-out gap. Late counts from the shift start once past the grace
 * period; early out counts only when the day is closed. Overtime is worked time beyond the shift's net
 * length plus its threshold.
 */
export function computeAttendanceDay(input: DayInput): DayResult {
  const punches = [...input.punches].sort((a, b) => a.serverTime.getTime() - b.serverTime.getTime());
  let openSince: Date | null = null;
  let lastPairEnd: Date | null = null;
  let firstIn: Date | null = null;
  let lastOut: Date | null = null;
  let pairedMs = 0;
  let breakMs = 0;
  for (const punch of punches) {
    if (punch.type === 'IN' && !openSince) {
      openSince = punch.serverTime;
      firstIn ??= punch.serverTime;
      if (lastPairEnd) {
        breakMs += punch.serverTime.getTime() - lastPairEnd.getTime();
      }
    } else if (punch.type === 'OUT' && openSince) {
      pairedMs += punch.serverTime.getTime() - openSince.getTime();
      lastOut = lastPairEnd = punch.serverTime;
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
    const late = minutesBetween(window.start, firstIn);
    lateMinutes = late > shift.graceMinutes ? late : 0;
    if (!open && lastOut) {
      earlyOutMinutes = minutesBetween(lastOut, window.end);
    }
    overtimeMinutes = Math.max(0, workedMinutes - window.netMinutes - shift.overtimeThresholdMinutes);
  }

  return {
    status: dayStatus(input, { hasPunches: firstIn !== null, open, workedMinutes, netMinutes }),
    firstIn,
    lastOut,
    workedMinutes,
    lateMinutes,
    earlyOutMinutes,
    overtimeMinutes,
    breakMinutes,
  };
}

function dayStatus(
  input: DayInput,
  day: { hasPunches: boolean; open: boolean; workedMinutes: number; netMinutes: number | null },
): AttendanceStatusValue {
  if (input.regularizationPending) {
    return 'REGULARIZATION_PENDING';
  }
  if (day.hasPunches) {
    if (day.open) {
      return 'INCOMPLETE';
    }
    return day.netMinutes !== null && day.workedMinutes < day.netMinutes / 2 ? 'HALF_DAY' : 'PRESENT';
  }
  if (input.onLeave) {
    return 'LEAVE';
  }
  if (input.holiday) {
    return 'HOLIDAY';
  }
  if (input.shift?.weeklyOff.includes(weekdayOf(input.workDate))) {
    return 'WEEKOFF';
  }
  return 'ABSENT';
}
