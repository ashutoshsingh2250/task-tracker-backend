export const WEEKDAYS = ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] as const;
export type WeekdayValue = (typeof WEEKDAYS)[number];

export const MINUTES_PER_DAY = 24 * 60;
export const MAX_SHIFT_MINUTES = 16 * 60;
export const MAX_GRACE_MINUTES = 120;
export const MAX_OVERTIME_THRESHOLD_MINUTES = 8 * 60;

const LOCAL_TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;
const CALENDAR_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Calendar dates the API accepts, so a typo such as year 0202 is rejected. */
export const DATE_RANGE = { min: '2000-01-01', max: '2100-12-31' } as const;

/** "HH:mm" (24-hour, local to the site) to minutes after midnight, or null. */
export function parseLocalTime(value: string): number | null {
  const match = LOCAL_TIME.exec(value);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

export function formatLocalTime(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
}

/** Length of a shift. An end at or before the start means the shift ends the next day; equal times mean 24 hours. */
export function shiftDurationMinutes(startMinute: number, endMinute: number): number {
  return ((endMinute - startMinute + MINUTES_PER_DAY - 1) % MINUTES_PER_DAY) + 1;
}

export function isOvernight(startMinute: number, endMinute: number): boolean {
  return endMinute <= startMinute;
}

/** Field errors for a shift's times and break, or an empty list. */
export function shiftTimingErrors(shift: { startMinute: number; endMinute: number; breakMinutes: number }): {
  field: string;
  message: string;
}[] {
  const duration = shiftDurationMinutes(shift.startMinute, shift.endMinute);
  if (duration > MAX_SHIFT_MINUTES) {
    return [{ field: 'endTime', message: `A shift lasts at most ${MAX_SHIFT_MINUTES / 60} hours.` }];
  }
  if (shift.breakMinutes >= duration) {
    return [{ field: 'breakMinutes', message: 'The break must be shorter than the shift.' }];
  }
  return [];
}

/** Working days are stored as their complement, `weeklyOff`. Both are in Monday-first order. */
export function weeklyOffFor(workingDays: readonly WeekdayValue[]): WeekdayValue[] {
  return WEEKDAYS.filter((day) => !workingDays.includes(day));
}

export function workingDaysFor(weeklyOff: readonly WeekdayValue[]): WeekdayValue[] {
  return WEEKDAYS.filter((day) => !weeklyOff.includes(day));
}

/** A plain calendar date "YYYY-MM-DD" that exists and is within DATE_RANGE. */
export function isCalendarDate(value: string): boolean {
  const match = CALENDAR_DATE.exec(value);
  if (!match || value < DATE_RANGE.min || value > DATE_RANGE.max) {
    return false;
  }
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return date.toISOString().slice(0, 10) === value;
}

/** A calendar date as Prisma passes it to a `date` column (midnight UTC, no zone shift). */
export function toDateColumn(value: string): Date {
  return new Date(`${value}T00:00:00.000Z`);
}

export function fromDateColumn(value: Date): string {
  return value.toISOString().slice(0, 10);
}
