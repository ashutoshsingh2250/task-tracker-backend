import { describe, expect, it } from 'vitest';
import { recurrenceOccurrences, recurrenceStart, RecurrenceRuleError } from './task-recurrence.js';

const UTC = 'UTC';
const base = {
  timeZone: UTC,
  startAt: null,
  dueAt: new Date('2026-12-07T09:15:00Z'),
  createdAt: new Date('2026-12-01T00:00:00Z'),
};

describe('task recurrence', () => {
  it('parses daily rules and keeps the due time', () => {
    const rows = recurrenceOccurrences({ ...base, rule: 'FREQ=DAILY;COUNT=4' }, new Date('2026-12-07T00:00:00Z'));
    expect(rows.map(({ date, dueAt }) => [date, dueAt?.toISOString()])).toEqual([
      ['2026-12-08', '2026-12-08T09:15:00.000Z'],
      ['2026-12-09', '2026-12-09T09:15:00.000Z'],
      ['2026-12-10', '2026-12-10T09:15:00.000Z'],
    ]);
  });

  it('supports weekly weekdays and monthly days without invalid calendar dates', () => {
    expect(recurrenceOccurrences({ ...base, rule: 'FREQ=WEEKLY;BYDAY=MO,WE;COUNT=5' }, new Date('2026-12-07T00:00:00Z')).map((row) => row.date)).toEqual(['2026-12-09', '2026-12-14', '2026-12-16', '2026-12-21']);
    const monthly = recurrenceOccurrences({ ...base, rule: 'FREQ=MONTHLY;BYMONTHDAY=28;COUNT=3' }, new Date('2026-12-07T00:00:00Z'));
    expect(monthly.map((row) => row.date)).toEqual(['2026-12-28']);
    expect(recurrenceOccurrences({ ...base, rule: 'FREQ=MONTHLY;BYMONTHDAY=28;COUNT=4' }, new Date('2026-12-07T00:00:00Z')).map((row) => row.date)).toEqual(['2026-12-28']);
  });

  it('retains the start-to-due offset and allows a recurrence with no due date', () => {
    const [occurrence] = recurrenceOccurrences({ ...base, startAt: new Date('2026-12-07T08:15:00Z'), rule: 'FREQ=DAILY;COUNT=3' }, new Date('2026-12-07T00:00:00Z'));
    expect(occurrence.startAt?.toISOString()).toBe('2026-12-08T08:15:00.000Z');
    expect(occurrence.dueAt?.toISOString()).toBe('2026-12-08T09:15:00.000Z');
    const offsetStart = recurrenceOccurrences({ ...base, startAt: new Date('2026-12-06T08:15:00Z'), rule: 'FREQ=DAILY;COUNT=3' }, new Date('2026-12-07T00:00:00Z'));
    expect(offsetStart[0].startAt?.toISOString()).toBe('2026-12-07T08:15:00.000Z');
    const noDue = recurrenceOccurrences({ ...base, dueAt: null, startAt: new Date('2026-12-07T09:15:00Z'), rule: 'FREQ=DAILY;COUNT=2' }, new Date('2026-12-07T00:00:00Z'));
    expect(noDue[0].dueAt).toBeNull();
  });

  it('interprets recurring dates at the original local wall time across daylight saving', () => {
    const firstAt = new Date('2026-03-07T14:30:00Z');
    const result = recurrenceOccurrences({ timeZone: 'America/New_York', startAt: null, dueAt: firstAt, createdAt: firstAt, rule: 'FREQ=DAILY;COUNT=3' }, new Date('2026-03-07T00:00:00Z'));
    expect(result.map((row) => row.dueAt?.toISOString())).toEqual(['2026-03-08T13:30:00.000Z', '2026-03-09T13:30:00.000Z']);
  });

  it.each([
    'FREQ=YEARLY',
    'FREQ=DAILY;BYDAY=MO',
    'FREQ=WEEKLY;BYDAY=-1MO',
    'FREQ=MONTHLY;BYMONTHDAY=29',
    'FREQ=DAILY;INTERVAL=31',
    'FREQ=DAILY;COUNT=1001',
    'FREQ=DAILY;COUNT=2;UNTIL=20261210',
    'FREQ=DAILY;BYHOUR=9',
    'FREQ=DAILY;UNTIL=20261210T090000',
  ])('rejects unsupported or out-of-bounds rule %s', (rule) => {
    expect(() => recurrenceStart(rule, UTC, base.dueAt)).toThrow(RecurrenceRuleError);
  });

  it('rejects invalid timezones and malformed rules', () => {
    expect(() => recurrenceStart('FREQ=DAILY', 'Not/AZone', base.dueAt)).toThrow(RecurrenceRuleError);
    expect(() => recurrenceStart('FREQ=DAILY;;COUNT=2', UTC, base.dueAt)).toThrow(RecurrenceRuleError);
  });

  it('skips the master date and returns only dates after an occurrence cursor', () => {
    const rows = recurrenceOccurrences({ ...base, rule: 'FREQ=DAILY;COUNT=5' }, new Date('2026-12-07T00:00:00Z'), { afterDate: '2026-12-09' });
    expect(rows.map((row) => row.date)).toEqual(['2026-12-10', '2026-12-11']);
  });
});
