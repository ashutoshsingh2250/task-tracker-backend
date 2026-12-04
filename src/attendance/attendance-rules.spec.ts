import { describe, expect, it } from 'vitest';
import {
  formatLocalTime,
  fromDateColumn,
  isCalendarDate,
  isOvernight,
  parseLocalTime,
  shiftDurationMinutes,
  shiftTimingErrors,
  toDateColumn,
  weeklyOffFor,
  workingDaysFor,
} from './attendance-rules.js';

describe('local times', () => {
  it('parses HH:mm in 24-hour form and formats it back', () => {
    expect(parseLocalTime('00:00')).toBe(0);
    expect(parseLocalTime('09:30')).toBe(570);
    expect(parseLocalTime('23:59')).toBe(1439);
    for (const bad of ['24:00', '9:30', '09:60', '09:30:00', '', 'noon']) {
      expect(parseLocalTime(bad), bad).toBeNull();
    }
    expect(formatLocalTime(570)).toBe('09:30');
    expect(formatLocalTime(0)).toBe('00:00');
  });
});

describe('shift duration', () => {
  it('measures day shifts, overnight shifts, and equal times as 24 hours', () => {
    expect(shiftDurationMinutes(9 * 60, 18 * 60)).toBe(540);
    expect(shiftDurationMinutes(22 * 60, 6 * 60)).toBe(480);
    expect(shiftDurationMinutes(23 * 60 + 30, 0)).toBe(30);
    expect(shiftDurationMinutes(8 * 60, 8 * 60)).toBe(1440);
    expect(isOvernight(22 * 60, 6 * 60)).toBe(true);
    expect(isOvernight(9 * 60, 18 * 60)).toBe(false);
  });

  it('allows up to 16 hours, overnight included, and rejects longer shifts', () => {
    expect(shiftTimingErrors({ startMinute: 6 * 60, endMinute: 22 * 60, breakMinutes: 0 })).toEqual([]);
    expect(shiftTimingErrors({ startMinute: 18 * 60, endMinute: 10 * 60, breakMinutes: 60 })).toEqual([]);
    expect(shiftTimingErrors({ startMinute: 6 * 60, endMinute: 22 * 60 + 1, breakMinutes: 0 })).toEqual([
      { field: 'endTime', message: 'A shift lasts at most 16 hours.' },
    ]);
    expect(shiftTimingErrors({ startMinute: 18 * 60, endMinute: 10 * 60 + 1, breakMinutes: 0 })).toHaveLength(1);
    expect(shiftTimingErrors({ startMinute: 9 * 60, endMinute: 9 * 60, breakMinutes: 0 })).toHaveLength(1);
  });

  it('needs the break to be shorter than the shift', () => {
    expect(shiftTimingErrors({ startMinute: 9 * 60, endMinute: 10 * 60, breakMinutes: 59 })).toEqual([]);
    expect(shiftTimingErrors({ startMinute: 9 * 60, endMinute: 10 * 60, breakMinutes: 60 })).toEqual([
      { field: 'breakMinutes', message: 'The break must be shorter than the shift.' },
    ]);
    expect(shiftTimingErrors({ startMinute: 23 * 60, endMinute: 60, breakMinutes: 121 })).toHaveLength(1);
  });
});

describe('working days', () => {
  it('stores the complement as weeklyOff, in Monday-first order', () => {
    expect(weeklyOffFor(['FRI', 'MON', 'TUE', 'WED', 'THU'])).toEqual(['SAT', 'SUN']);
    expect(workingDaysFor(['SUN', 'SAT'])).toEqual(['MON', 'TUE', 'WED', 'THU', 'FRI']);
    expect(workingDaysFor(weeklyOffFor(['SUN']))).toEqual(['SUN']);
  });
});

describe('calendar dates', () => {
  it('accepts real dates in range and rejects others', () => {
    for (const good of ['2027-01-26', '2028-02-29', '2000-01-01', '2100-12-31']) {
      expect(isCalendarDate(good), good).toBe(true);
    }
    for (const bad of ['2027-02-29', '2027-13-01', '2027-1-1', '1999-12-31', '2101-01-01', '2027-01-26T00:00:00Z', '']) {
      expect(isCalendarDate(bad), bad).toBe(false);
    }
  });

  it('round-trips through the date column without a timezone shift', () => {
    expect(fromDateColumn(toDateColumn('2027-03-31'))).toBe('2027-03-31');
    expect(toDateColumn('2027-03-31').toISOString()).toBe('2027-03-31T00:00:00.000Z');
  });
});
