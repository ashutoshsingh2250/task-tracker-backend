/**
 * Leave day-counting, overlap, and accrual rules (PROJECT_SPEC.md Section 8.5). Pure functions: they take
 * plain dates, day parts, and numbers, and return numbers or booleans. The services convert between these
 * and the Decimal columns.
 */
export type LeaveDayPart = 'FULL' | 'FIRST_HALF' | 'SECOND_HALF';
export type LeaveCoverage = 'NONE' | 'FIRST_HALF' | 'SECOND_HALF' | 'FULL';

export interface LeaveRange {
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  startDayPart: LeaveDayPart;
  endDayPart: LeaveDayPart;
}

export interface AccrualType {
  accrual: 'MONTHLY' | 'YEARLY' | 'ON_JOIN';
  accrualDays: number; // days credited per accrual period
}

function utc(date: string): number {
  return new Date(date + 'T00:00:00.000Z').getTime();
}

/** Whole days from a to b (b - a); negative when a is after b. */
export function dayDiff(a: string, b: string): number {
  return Math.round((utc(b) - utc(a)) / 86_400_000);
}

/** Full calendar days strictly between a and b (the start and end dates are excluded). */
export function daysBetweenExclusive(a: string, b: string): number {
  return Math.max(0, dayDiff(a, b) - 1);
}

/**
 * How many days of leave a range is: a full day part counts 1, a half day part counts 0.5. The start and
 * end dates count their own day part; every date strictly between them is a full day. Rounds to a tenth.
 */
export function rangeDays(start: string, end: string, startPart: LeaveDayPart, endPart: LeaveDayPart): number {
  if (start > end) {
    return 0;
  }
  if (start === end) {
    return startPart === 'FULL' ? 1 : 0.5;
  }
  const total = (startPart === 'FULL' ? 1 : 0.5) + (endPart === 'FULL' ? 1 : 0.5) + daysBetweenExclusive(start, end);
  return Math.round(total * 10) / 10;
}

/** Whether two ranges share at least one calendar date. ISO dates compare correctly as strings. */
export function rangesOverlap(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return aStart <= bEnd && bStart <= aEnd;
}

export interface YearPart {
  year: number;
  /** Whole days of the range falling in that calendar year, counting the start and end day parts. */
  days: number;
}

/**
 * Splits the day-count of a range across the calendar years it touches, for balance bookkeeping. A range
 * within one year is a single part; a range that crosses a year boundary (e.g. 29 Dec to 2 Jan) is two,
 * each with the days that fall in that year. The start and end day parts are assigned to their own year.
 */
export function rangeDaysByYear(start: string, end: string, startPart: LeaveDayPart, endPart: LeaveDayPart): YearPart[] {
  if (start > end) {
    return [];
  }
  if (start === end) {
    return [{ year: Number(start.slice(0, 4)), days: startPart === 'FULL' ? 1 : 0.5 }];
  }
  const startYear = Number(start.slice(0, 4));
  const endYear = Number(end.slice(0, 4));
  if (startYear === endYear) {
    return [{ year: startYear, days: rangeDays(start, end, startPart, endPart) }];
  }
  // Cross-year: the start year runs to 31 Dec, the end year runs from 1 Jan.
  const startYearDays = rangeDays(start, startYear + '-12-31', startPart, 'FULL');
  const endYearDays = rangeDays(endYear + '-01-01', end, 'FULL', endPart);
  const middle: YearPart[] = [];
  for (let y = startYear + 1; y < endYear; y += 1) {
    middle.push({ year: y, days: 365 + (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 1 : 0) });
  }
  return [{ year: startYear, days: startYearDays }, ...middle, { year: endYear, days: endYearDays }];
}

/** What part of date an approved leave covers: NONE, a half, or the full day. */
export function dayPartCoverage(range: LeaveRange, date: string): LeaveCoverage {
  if (date < range.startDate || date > range.endDate) {
    return 'NONE';
  }
  if (date === range.startDate && date === range.endDate) {
    return range.startDayPart === 'FULL' ? 'FULL' : range.startDayPart;
  }
  if (date === range.startDate) {
    return range.startDayPart;
  }
  if (date === range.endDate) {
    return range.endDayPart;
  }
  return 'FULL';
}

/**
 * Whether the leave covers the whole date (a LEAVE day): between start and end it is full; the start and
 * end dates are full only with a FULL day part. A half-day date is not a full leave day (docs/DECISIONS.md).
 */
export function leaveCoversDate(range: LeaveRange, date: string): boolean {
  return dayPartCoverage(range, date) === 'FULL';
}

export interface AccrualInput {
  accrual: AccrualType['accrual'];
  accrualDays: number;
  /** The local date the user joined (first active period). */
  joinDate: string;
  /** The local date being accrued through. */
  asOfDate: string;
  /** The calendar year the balance row is for. */
  year: number;
}

/**
 * The days of a balance credited by accrual for year once accrued through asOfDate
 * (docs/DECISIONS.md, "Leave choices"). ON_JOIN credits once in the join year; YEARLY credits once at the
 * start of the year (if the user had joined by then); MONTHLY credits accrualDays for each month of the
 * year whose first day has passed (or is the join month, in the join year).
 */
export function accrualCreditedDays(input: AccrualInput): number {
  const yearPrefix = input.year + '-';
  const monthOf = (date: string) => Number(date.slice(5, 7));
  switch (input.accrual) {
    case 'ON_JOIN':
      return input.joinDate.startsWith(yearPrefix) ? input.accrualDays : 0;
    case 'YEARLY': {
      const yearStart = input.year + '-01-01';
      return input.joinDate <= yearStart ? input.accrualDays : 0;
    }
    case 'MONTHLY': {
      let months = 0;
      for (let m = 1; m <= 12; m++) {
        const firstOf = input.year + '-' + String(m).padStart(2, '0') + '-01';
        if (firstOf > input.asOfDate) {
          break; // later months have not accrued yet
        }
        const joinedThisYear = input.joinDate.startsWith(yearPrefix);
        if (joinedThisYear && monthOf(input.joinDate) > m) {
          continue; // not yet joined that month
        }
        months += 1;
      }
      return Math.round(input.accrualDays * months * 100) / 100;
    }
  }
}

/** The next boundary after or at through that another accrual credit would be due at. */
export function nextAccrualBoundary(type: AccrualType, through: string): string | null {
  const year = Number(through.slice(0, 4));
  switch (type.accrual) {
    case 'MONTHLY':
      return through.slice(0, 7) + '-01';
    case 'YEARLY':
      return year + 1 + '-01-01';
    case 'ON_JOIN':
      return null; // credited once at join; nothing more
  }
}

/** Every calendar date from start to end, inclusive, as YYYY-MM-DD (empty when start is after end). */
export function eachDate(start: string, end: string): string[] {
  if (start > end) {
    return [];
  }
  const dates: string[] = [];
  const cursor = new Date(start + 'T00:00:00.000Z');
  const last = new Date(end + 'T00:00:00.000Z').getTime();
  for (;;) {
    const current = cursor.getTime();
    dates.push(new Date(current).toISOString().slice(0, 10));
    if (current === last) {
      break;
    }
    cursor.setTime(current + 86_400_000);
  }
  return dates;
}

/** The concrete dates a candidate range shares with a set of known dates (holidays, other leave). */
export function sharedDates(start: string, end: string, knownDates: readonly string[]): string[] {
  const known = new Set(knownDates);
  return eachDate(start, end).filter((date) => known.has(date));
}


/**
 * An active period in local dates (PROJECT_SPEC.md Section 8.2): the local day a period started and the local
 * day it ended, or null while the user is still active.
 */
export interface ActivePeriod {
  startedOn: string;
  endedOn: string | null;
}

/**
 * Whether every date of the range sits inside one of the user's active periods. A period covers its start
 * through its end date (the end date still counts while active), and is open-ended when endedOn is null. A
 * range that touches a date outside every period (before join, after leaving, or a gap) is not valid.
 */
export function withinActivePeriods(range: { startDate: string; endDate: string }, periods: ActivePeriod[]): boolean {
  if (periods.length === 0) {
    return false;
  }
  for (const date of eachDate(range.startDate, range.endDate)) {
    if (!periods.some((period) => period.startedOn <= date && (period.endedOn === null || period.endedOn > date))) {
      return false;
    }
  }
  return true;
}

/** The user's join date: the local date of the first active period's start, or null without a period. */
export function joinDateOf(periods: ActivePeriod[]): string | null {
  if (periods.length === 0) {
    return null;
  }
  return periods.reduce((earliest, period) => (period.startedOn < earliest ? period.startedOn : earliest), periods[0].startedOn);
}
