import { describe, expect, it } from 'vitest';
import { isIanaTimezone, localDate } from './timezone.js';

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
