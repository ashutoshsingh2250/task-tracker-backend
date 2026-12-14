import { describe, expect, it } from 'vitest';
import { TimesheetsRepository } from './timesheets.repository.js';
import { dayOverrun, inWeek, isValidLoggedMinutes, startOfWeek, weekDates } from './timesheets-rules.js';

describe('timesheetSettingsOf', () => {
  const repository = new TimesheetsRepository();

  it.each([
    [null, 30],
    [{}, 30],
    [{ timesheets: {} }, 30],
    [{ timesheets: { workLogToleranceMinutes: '30' } }, 30],
    [{ timesheets: { workLogToleranceMinutes: 30.5 } }, 30],
    [{ timesheets: { workLogToleranceMinutes: -1 } }, 30],
    [{ timesheets: { workLogToleranceMinutes: 481 } }, 30],
    [{ timesheets: { workLogToleranceMinutes: 0 } }, 0],
    [{ timesheets: { workLogToleranceMinutes: 480 } }, 480],
  ])('normalizes %j to %i', (settings, expected) => {
    expect(repository.timesheetSettingsOf(settings as never).workLogToleranceMinutes).toBe(expected);
  });
});
describe('startOfWeek', () => {
  it('maps every weekday of the week to its Monday', () => {
    expect(startOfWeek('2026-02-23')).toBe('2026-02-23'); // Monday
    expect(startOfWeek('2026-02-26')).toBe('2026-02-23'); // Thursday
    expect(startOfWeek('2026-03-01')).toBe('2026-02-23'); // Sunday
  });

  it('starts the week on its own Monday', () => {
    expect(startOfWeek('2026-03-02')).toBe('2026-03-02'); // the next Monday
  });
});

describe('weekDates', () => {
  it('returns the seven days of the week, Monday first', () => {
    expect(weekDates('2026-02-23')).toEqual(['2026-02-23', '2026-02-24', '2026-02-25', '2026-02-26', '2026-02-27', '2026-02-28', '2026-03-01']);
  });
});

describe('inWeek', () => {
  it('accepts only the seven days of the week', () => {
    expect(inWeek('2026-02-22', '2026-02-23')).toBe(false); // the Sunday before
    expect(inWeek('2026-02-23', '2026-02-23')).toBe(true);
    expect(inWeek('2026-03-01', '2026-02-23')).toBe(true);
    expect(inWeek('2026-03-02', '2026-02-23')).toBe(false); // the Monday after
  });
});

describe('isValidLoggedMinutes', () => {
  it('accepts a whole minute from 1 to 1440 only', () => {
    expect(isValidLoggedMinutes(1)).toBe(true);
    expect(isValidLoggedMinutes(480)).toBe(true);
    expect(isValidLoggedMinutes(1440)).toBe(true);
    expect(isValidLoggedMinutes(0)).toBe(false);
    expect(isValidLoggedMinutes(1441)).toBe(false);
    expect(isValidLoggedMinutes(60.5)).toBe(false);
    expect(isValidLoggedMinutes(-10)).toBe(false);
  });
});

describe('dayOverrun', () => {
  it('warns when the logged time is more than the worked time plus the tolerance', () => {
    expect(dayOverrun('2026-02-23', 480, 450, 30).exceeds).toBe(false); // 480 <= 450 + 30
    expect(dayOverrun('2026-02-23', 481, 450, 30).exceeds).toBe(true); // 481 > 480
    expect(dayOverrun('2026-02-23', 300, 450, 30).exceeds).toBe(false);
  });

  it('does not compare when there is no worked time for the day', () => {
    const overrun = dayOverrun('2026-02-23', 480, null, 30);
    expect(overrun.exceeds).toBe(false);
    expect(overrun.workedMinutes).toBe(0);
  });

  it('reports the numbers the client shows', () => {
    expect(dayOverrun('2026-02-23', 500, 455, 30)).toEqual({ date: '2026-02-23', loggedMinutes: 500, workedMinutes: 455, toleranceMinutes: 30, exceeds: true }); // 500 > 455 + 30
  });
});