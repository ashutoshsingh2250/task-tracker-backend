import { describe, expect, it } from 'vitest';
import { addDays, isIanaTimezone, localDate, localMinuteOfDay, weekdayOf, zonedInstant } from './timezone.js';

describe('isIanaTimezone', () => {
  it.each(['UTC', 'Asia/Kolkata', 'Asia/Calcutta', 'America/Argentina/Buenos_Aires', 'Etc/GMT+5', 'America/Port-au-Prince'])(
    'accepts %s',
    (timezone) => {
      expect(isIanaTimezone(timezone)).toBe(true);
    },
  );

  it.each(['', 'IST', 'EST', 'asia/kolkata', 'Asia/Kolkatta', 'Mars/Olympus_Mons', '+05:30', 'Asia/../Kolkata', 'Asia/Kolkata '])(
    'rejects %j',
    (timezone) => {
      expect(isIanaTimezone(timezone)).toBe(false);
    },
  );
});

describe('localDate', () => {
  it('gives the calendar date in the timezone, not in UTC', () => {
    const at = new Date('2026-12-03T20:00:00Z');
    expect(localDate(at, 'UTC')).toBe('2026-12-03');
    expect(localDate(at, 'Asia/Kolkata')).toBe('2026-12-04');
    expect(localDate(at, 'America/Los_Angeles')).toBe('2026-12-03');
  });
});

describe('localMinuteOfDay', () => {
  it('gives minutes after local midnight', () => {
    expect(localMinuteOfDay(new Date('2026-12-03T20:00:00Z'), 'Asia/Kolkata')).toBe(90);
    expect(localMinuteOfDay(new Date('2026-12-03T00:00:00Z'), 'UTC')).toBe(0);
    expect(localMinuteOfDay(new Date('2026-12-03T23:59:30Z'), 'UTC')).toBe(1439);
  });
});

describe('zonedInstant', () => {
  it('converts a local date and minute to UTC', () => {
    expect(zonedInstant('2026-12-04', 9 * 60, 'Asia/Kolkata').toISOString()).toBe('2026-12-04T03:30:00.000Z');
    expect(zonedInstant('2026-12-04', 0, 'UTC').toISOString()).toBe('2026-12-04T00:00:00.000Z');
    expect(zonedInstant('2026-07-01', 9 * 60, 'America/New_York').toISOString()).toBe('2026-07-01T13:00:00.000Z');
  });

  it('moves a time skipped by a daylight-saving change past the gap, and takes the first of a repeated time', () => {
    expect(zonedInstant('2026-03-08', 150, 'America/New_York').toISOString()).toBe('2026-03-08T07:30:00.000Z');
    expect(zonedInstant('2026-11-01', 90, 'America/New_York').toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(zonedInstant('2026-10-25', 150, 'Europe/Berlin').toISOString()).toBe('2026-10-25T00:30:00.000Z');
  });
});

describe('calendar helpers', () => {
  it('adds days across month and year ends', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('gives the weekday', () => {
    expect(weekdayOf('2026-12-05')).toBe('SAT');
    expect(weekdayOf('2026-12-07')).toBe('MON');
  });
});
