import { addDays, weekdayOf } from '../common/timezone.js';

/**
 * The week math and the worked-minutes warning for timesheets (PROJECT_SPEC.md Section 8.6, deliverable 11).
 * Pure functions, covered by timesheets-rules.spec.ts. A week is the ISO week: Monday through Sunday,
 * identified by its Monday (the week key).
 */

type Weekday = 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';
const WEEKDAY_INDEX: Record<Weekday, number> = {
  MON: 0, TUE: 1, WED: 2, THU: 3, FRI: 4, SAT: 5, SUN: 6,
};

/** The Monday of the week that contains the date (YYYY-MM-DD), as YYYY-MM-DD. */
export function startOfWeek(date: string): string {
  const weekday = weekdayOf(date);
  return addDays(date, -WEEKDAY_INDEX[weekday]);
}

/** The seven dates of the week that starts on Monday, Monday first. */
export function weekDates(monday: string): string[] {
  return [0, 1, 2, 3, 4, 5, 6].map((offset) => addDays(monday, offset));
}

/** Whether a date falls in the week that starts on Monday. */
export function inWeek(date: string, monday: string): boolean {
  return date >= monday && date <= addDays(monday, 6);
}

export interface DayOverrun {
  date: string;
  loggedMinutes: number;
  workedMinutes: number;
  toleranceMinutes: number;
  /** True when the logged time is more than the worked time plus the tolerance. */
  exceeds: boolean;
}

/**
 * The Section 8.6 warning: does a day's logged time exceed its worked time by more than the tenant
 * tolerance? A missing worked time (no attendance day) means nothing is compared: it is not an overrun.
 */
export function dayOverrun(date: string, loggedMinutes: number, workedMinutes: number | null, toleranceMinutes: number): DayOverrun {
  const exceeds = workedMinutes !== null && loggedMinutes > workedMinutes + toleranceMinutes;
  return { date, loggedMinutes, workedMinutes: workedMinutes ?? 0, toleranceMinutes, exceeds };
}

/** A logged minute is a whole, positive number up to a full day. */
export function isValidLoggedMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes > 0 && minutes <= 1440;
}

/** The ISO week key of a date: its Monday, YYYY-MM-DD. */
export function weekKey(date: string): string {
  return startOfWeek(date);
}