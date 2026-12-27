import { describe, expect, it } from 'vitest';
import {
  activeOnDate,
  computeAttendanceDay,
  dayCloseAt,
  dayFinalizesAt,
  type DayInput,
  effectiveDayPunches,
  fullDayLeaveCovers,
  type ShiftTiming,
  shiftWindow,
  workDateForCheckIn,
} from './attendance-day.js';

const TZ = 'Asia/Kolkata';
/** 2026-12-07 is a Monday. Times are IST (UTC+05:30). */
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);

const DAY_SHIFT: ShiftTiming = {
  shiftId: 'day',
  startMinute: 9 * 60,
  endMinute: 18 * 60,
  breakMinutes: 60,
  graceMinutes: 10,
  overtimeThresholdMinutes: 30,
  weeklyOff: ['SAT', 'SUN'],
};
const NIGHT_SHIFT: ShiftTiming = { ...DAY_SHIFT, shiftId: 'night', startMinute: 22 * 60, endMinute: 6 * 60, breakMinutes: 30 };

const day = (overrides: Partial<DayInput>): DayInput => ({
  workDate: '2026-12-07',
  timezone: TZ,
  punches: [],
  shift: DAY_SHIFT,
  holiday: false,
  onLeave: false,
  closed: true,
  active: true,
  regularizationPending: false,
  rejectedOnReview: false,
  ...overrides,
});
const punch = (type: 'IN' | 'OUT', time: string, date = '2026-12-07') => ({ type, occurredAt: ist(date, time) });

describe('shiftWindow', () => {
  it('places the shift in the site timezone, overnight shifts ending the next day', () => {
    expect(shiftWindow('2026-12-07', TZ, DAY_SHIFT)).toEqual({ start: ist('2026-12-07', '09:00'), end: ist('2026-12-07', '18:00'), netMinutes: 480 });
    expect(shiftWindow('2026-12-07', TZ, NIGHT_SHIFT)).toEqual({ start: ist('2026-12-07', '22:00'), end: ist('2026-12-08', '06:00'), netMinutes: 450 });
  });
});

describe('computeAttendanceDay', () => {
  it('is PRESENT for a full day, with the untaken break taken off', () => {
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '18:00')] }))).toEqual({
      status: 'PRESENT',
      record: true,
      reviewFlags: [],
      firstIn: ist('2026-12-07', '09:00'),
      lastOut: ist('2026-12-07', '18:00'),
      workedMinutes: 480,
      lateMinutes: 0,
      earlyOutMinutes: 0,
      overtimeMinutes: 0,
      breakMinutes: 0,
    });
  });

  it('counts a punched-out break toward the shift break', () => {
    const result = computeAttendanceDay(
      day({ punches: [punch('IN', '09:00'), punch('OUT', '13:00'), punch('IN', '13:45'), punch('OUT', '18:00')] }),
    );
    // 240 + 255 paired minutes, less the 15 of the 60-minute break not taken.
    expect(result).toMatchObject({ breakMinutes: 45, workedMinutes: 480 });
  });

  it('does not take more than the shift break off when a longer break was punched', () => {
    const result = computeAttendanceDay(
      day({ punches: [punch('IN', '09:00'), punch('OUT', '12:00'), punch('IN', '14:00'), punch('OUT', '18:00')] }),
    );
    expect(result).toMatchObject({ breakMinutes: 120, workedMinutes: 420, status: 'PRESENT' });
  });

  it('counts late only past the grace period, from the shift start', () => {
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:10'), punch('OUT', '18:00')] })).lateMinutes).toBe(0);
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:11'), punch('OUT', '18:00')] })).lateMinutes).toBe(11);
  });

  it('counts early out and overtime past the threshold', () => {
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '17:15')] }))).toMatchObject({
      earlyOutMinutes: 45,
      overtimeMinutes: 0,
    });
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '18:30')] })).overtimeMinutes).toBe(0);
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '19:00')] })).overtimeMinutes).toBe(30);
    expect(
      computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '19:00')], shift: { ...DAY_SHIFT, overtimeThresholdMinutes: 0 } }))
        .overtimeMinutes,
    ).toBe(60);
  });

  it('is HALF_DAY below half the net shift, and PRESENT at half', () => {
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '13:59')] }))).toMatchObject({
      status: 'HALF_DAY',
      workedMinutes: 239,
    });
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '14:00')] }))).toMatchObject({
      status: 'PRESENT',
      workedMinutes: 240,
    });
  });

  it('is INCOMPLETE while a session is open, with no early out yet', () => {
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:30')] }))).toMatchObject({
      status: 'INCOMPLETE',
      lastOut: null,
      lateMinutes: 30,
      earlyOutMinutes: 0,
      workedMinutes: 0,
    });
  });

  it('computes an overnight shift on the date it started', () => {
    const result = computeAttendanceDay(
      day({ shift: NIGHT_SHIFT, punches: [punch('IN', '22:05'), punch('OUT', '06:00', '2026-12-08')] }),
    );
    expect(result).toMatchObject({ status: 'PRESENT', workedMinutes: 475 - 30, lateMinutes: 0, earlyOutMinutes: 0 });
  });

  it('without a shift, counts the paired time and is PRESENT', () => {
    expect(computeAttendanceDay(day({ shift: null, punches: [punch('IN', '10:00'), punch('OUT', '11:00')] }))).toMatchObject({
      status: 'PRESENT',
      workedMinutes: 60,
      lateMinutes: 0,
      overtimeMinutes: 0,
    });
  });

  it('ignores a check-in during an open session and a check-out without one', () => {
    const result = computeAttendanceDay(day({ punches: [punch('OUT', '08:00'), punch('IN', '09:00'), punch('IN', '10:00'), punch('OUT', '18:00')] }));
    expect(result).toMatchObject({ firstIn: ist('2026-12-07', '09:00'), workedMinutes: 480 });
  });

  it('counts no worked time past the last punch of a check-in left open at close', () => {
    const result = computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '13:00'), punch('IN', '14:00')] }));
    expect(result).toMatchObject({ status: 'INCOMPLETE', workedMinutes: 240 - 60 + 60, lastOut: ist('2026-12-07', '13:00'), earlyOutMinutes: 0 });
  });

  it('places the half-day threshold at half the net shift of an overnight shift', () => {
    // Net 450 minutes: under 225 worked is HALF_DAY.
    const night = (out: string) => day({ shift: NIGHT_SHIFT, punches: [punch('IN', '22:00'), punch('OUT', out, '2026-12-08')] });
    expect(computeAttendanceDay(night('02:14'))).toMatchObject({ status: 'HALF_DAY', workedMinutes: 254 - 30 });
    expect(computeAttendanceDay(night('02:15'))).toMatchObject({ status: 'PRESENT', workedMinutes: 255 - 30 });
  });

  it('counts the late start of an overnight shift across midnight', () => {
    const result = computeAttendanceDay(day({ shift: NIGHT_SHIFT, punches: [punch('IN', '00:15', '2026-12-08'), punch('OUT', '06:00', '2026-12-08')] }));
    expect(result).toMatchObject({ lateMinutes: 135, status: 'PRESENT' });
  });

  it('takes the break off only where it was not punched, at the exact break length', () => {
    const result = computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '13:00'), punch('IN', '14:00'), punch('OUT', '18:00')] }));
    expect(result).toMatchObject({ breakMinutes: 60, workedMinutes: 480 });
  });

  it('pairs a night-shift check-out after local midnight with the check-in on the previous calendar date, in any input order', () => {
    const result = computeAttendanceDay(day({ shift: NIGHT_SHIFT, punches: [punch('OUT', '06:00', '2026-12-08'), punch('IN', '22:00')] }));
    expect(result).toMatchObject({ status: 'PRESENT', firstIn: ist('2026-12-07', '22:00'), lastOut: ist('2026-12-08', '06:00'), workedMinutes: 450, reviewFlags: [] });
  });

  it('is INCOMPLETE, and recorded, for a check-out with no check-in (its check-in was rejected on review)', () => {
    for (const closed of [false, true]) {
      expect(computeAttendanceDay(day({ closed, punches: [punch('OUT', '18:00')], rejectedOnReview: true }))).toEqual({
        status: 'INCOMPLETE',
        record: true,
        reviewFlags: ['PUNCH_REJECTED_ON_REVIEW'],
        firstIn: null,
        lastOut: null,
        workedMinutes: 0,
        lateMinutes: 0,
        earlyOutMinutes: 0,
        overtimeMinutes: 0,
        breakMinutes: 0,
      });
    }
  });

  it('flags a day with a punch rejected on review, with or without punches left, after any worked-on flags', () => {
    expect(computeAttendanceDay(day({ punches: [], rejectedOnReview: true }))).toMatchObject({ status: 'ABSENT', reviewFlags: ['PUNCH_REJECTED_ON_REVIEW'] });
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '18:00')], holiday: true, rejectedOnReview: true })).reviewFlags).toEqual([
      'WORKED_ON_HOLIDAY',
      'PUNCH_REJECTED_ON_REVIEW',
    ]);
    expect(computeAttendanceDay(day({ punches: [punch('IN', '09:00'), punch('OUT', '18:00')], rejectedOnReview: false })).reviewFlags).toEqual([]);
  });
});

describe('status precedence', () => {
  type PunchKind = 'none' | 'open' | 'half' | 'full';
  const PUNCHES: Record<PunchKind, DayInput['punches']> = {
    none: [],
    open: [punch('IN', '09:00')],
    half: [punch('IN', '09:00'), punch('OUT', '12:00')],
    full: [punch('IN', '09:00'), punch('OUT', '18:00')],
  };
  const PUNCH_STATUS = { open: 'INCOMPLETE', half: 'HALF_DAY', full: 'PRESENT' } as const;
  const MONDAY = '2026-12-07';
  const SATURDAY = '2026-12-12';
  const cases = [];
  for (const kind of Object.keys(PUNCHES) as PunchKind[]) {
    for (const onLeave of [false, true]) {
      for (const holiday of [false, true]) {
        for (const weekOff of [false, true]) {
          cases.push({ kind, onLeave, holiday, weekOff });
        }
      }
    }
  }

  it.each(cases)('punches $kind, leave $onLeave, holiday $holiday, week-off $weekOff', ({ kind, onLeave, holiday, weekOff }) => {
    const date = weekOff ? SATURDAY : MONDAY;
    const result = computeAttendanceDay(
      day({ workDate: date, onLeave, holiday, punches: PUNCHES[kind].map((p) => ({ type: p.type, occurredAt: ist(date, p.occurredAt.toISOString().slice(11, 16)) })) }),
    );
    if (kind === 'none') {
      expect(result.status).toBe(onLeave ? 'LEAVE' : holiday ? 'HOLIDAY' : weekOff ? 'WEEKOFF' : 'ABSENT');
      expect(result.reviewFlags).toEqual([]);
    } else {
      expect(result.status).toBe(PUNCH_STATUS[kind]);
      expect(result.reviewFlags).toEqual([
        ...(onLeave ? ['WORKED_ON_LEAVE'] : []),
        ...(holiday ? ['WORKED_ON_HOLIDAY'] : []),
        ...(weekOff ? ['WORKED_ON_WEEKOFF'] : []),
      ]);
    }
    expect(result.record).toBe(true);
  });

  it('records a day without punches only once closed, for a user active on the date, with a shift', () => {
    for (const closed of [false, true]) {
      for (const active of [false, true]) {
        for (const shift of [null, DAY_SHIFT]) {
          for (const flags of [{}, { onLeave: true }, { holiday: true }]) {
            const result = computeAttendanceDay(day({ closed, active, shift, ...flags }));
            expect(result.record, JSON.stringify({ closed, active, shift: shift?.shiftId, flags })).toBe(closed && active && shift !== null);
          }
        }
      }
    }
  });

  it('records a day with punches whether or not it is closed or the user is active', () => {
    for (const closed of [false, true]) {
      for (const active of [false, true]) {
        expect(computeAttendanceDay(day({ closed, active, shift: null, punches: PUNCHES.open })).record).toBe(true);
      }
    }
  });

  it('still shows a status for a day it does not record', () => {
    expect(computeAttendanceDay(day({ closed: false }))).toMatchObject({ status: 'ABSENT', record: false });
    expect(computeAttendanceDay(day({ shift: null, holiday: true }))).toMatchObject({ status: 'HOLIDAY', record: false });
  });

  it('records a worked day on a date the user is not active (the deactivation date): the rule only stops absences', () => {
    for (const kind of ['open', 'half', 'full'] as const) {
      expect(computeAttendanceDay(day({ punches: PUNCHES[kind], active: false }))).toMatchObject({ status: PUNCH_STATUS[kind], record: true });
    }
    expect(computeAttendanceDay(day({ active: false }))).toMatchObject({ status: 'ABSENT', record: false });
  });

  it('sets REGULARIZATION_PENDING only for an open request, before every other rule, recorded as the day would be, minutes still computed', () => {
    const statuses = new Set<string>();
    for (const kind of Object.keys(PUNCHES) as PunchKind[]) {
      for (const flags of [{}, { onLeave: true }, { holiday: true }, { workDate: SATURDAY }, { closed: false }, { active: false }, { closed: false, active: false, shift: null }]) {
        const computed = computeAttendanceDay(day({ punches: PUNCHES[kind], ...flags }));
        statuses.add(computed.status);
        const pending = computeAttendanceDay(day({ punches: PUNCHES[kind], ...flags, regularizationPending: true }));
        expect(pending.status).toBe('REGULARIZATION_PENDING');
        expect({ ...pending, status: computed.status }).toEqual(computed);
      }
    }
    expect(statuses.has('REGULARIZATION_PENDING')).toBe(false);
    expect(computeAttendanceDay(day({ punches: [], closed: false, regularizationPending: true }))).toMatchObject({ status: 'REGULARIZATION_PENDING', record: false });
  });

  it('pairs punches by occurredAt, whatever order they arrive in', () => {
    const inOrder = [punch('IN', '09:00'), punch('OUT', '13:00'), punch('IN', '14:00'), punch('OUT', '18:00')];
    const shuffled = [inOrder[3], inOrder[1], inOrder[0], inOrder[2]];
    const expected = computeAttendanceDay(day({ punches: inOrder }));
    expect(expected).toMatchObject({ firstIn: ist('2026-12-07', '09:00'), lastOut: ist('2026-12-07', '18:00'), workedMinutes: 480, breakMinutes: 60 });
    expect(computeAttendanceDay(day({ punches: shuffled }))).toEqual(expected);
  });
});

describe('effectiveDayPunches', () => {
  const at = (iso: string) => new Date(iso);
  const device = (type: 'IN' | 'OUT', time: string) => ({
    type,
    occurredAt: ist('2026-12-07', time),
    source: 'WEB',
    regularizationRequestId: null,
    superseded: false,
    createdAt: ist('2026-12-07', time),
  });
  const regularized = (type: 'IN' | 'OUT', time: string, requestId: string, approvedAt: string, superseded = false) => ({
    type,
    occurredAt: ist('2026-12-07', time),
    source: 'REGULARIZATION',
    regularizationRequestId: requestId,
    superseded,
    createdAt: at(approvedAt),
  });

  it('keeps every punch of a day without approved regularizations', () => {
    const punches = [device('IN', '09:00'), device('OUT', '18:00')];
    expect(effectiveDayPunches(punches)).toEqual(punches);
  });

  it('keeps only the latest approved regularization, superseding the device punches and earlier approvals', () => {
    const first = [regularized('IN', '09:00', 'a', '2026-12-08T05:00:00Z'), regularized('OUT', '17:00', 'a', '2026-12-08T05:00:00Z')];
    const latest = [regularized('IN', '09:30', 'b', '2026-12-09T05:00:00Z'), regularized('OUT', '18:00', 'b', '2026-12-09T05:00:00Z')];
    expect(effectiveDayPunches([device('IN', '09:45'), ...first, device('OUT', '12:00')])).toEqual(first);
    expect(effectiveDayPunches([...latest, device('IN', '09:45'), ...first])).toEqual(latest);
  });

  it('keeps only the request in force: a superseded request never counts, even if it was approved later', () => {
    const inForce = [regularized('IN', '09:30', 'b', '2026-12-08T05:00:00Z'), regularized('OUT', '18:00', 'b', '2026-12-08T05:00:00Z')];
    const superseded = [regularized('IN', '09:00', 'a', '2026-12-09T05:00:00Z', true), regularized('OUT', '17:00', 'a', '2026-12-09T05:00:00Z', true)];
    expect(effectiveDayPunches([device('IN', '09:45'), ...superseded, ...inForce])).toEqual(inForce);
  });

  it('falls back to the device punches, never a superseded correction, when no request is in force', () => {
    const devicePunches = [device('IN', '09:45'), device('OUT', '18:15')];
    const punches = [devicePunches[0], regularized('IN', '09:00', 'a', '2026-12-09T05:00:00Z', true), devicePunches[1]];
    expect(effectiveDayPunches(punches)).toEqual(devicePunches);
  });

  it('computes the day from the approved times', () => {
    const punches = effectiveDayPunches([device('IN', '11:00'), regularized('IN', '09:00', 'a', '2026-12-08T05:00:00Z'), regularized('OUT', '18:00', 'a', '2026-12-08T05:00:00Z')]);
    expect(computeAttendanceDay(day({ punches }))).toMatchObject({ status: 'PRESENT', firstIn: ist('2026-12-07', '09:00'), workedMinutes: 480, lateMinutes: 0 });
  });
});

describe('dayCloseAt', () => {
  it('closes a day shift at the next local midnight when the shift end plus buffer is earlier', () => {
    expect(dayCloseAt('2026-12-07', TZ, DAY_SHIFT, 180)).toEqual(ist('2026-12-08', '00:00'));
  });

  it('closes at the shift end plus the buffer when that is after midnight', () => {
    const late = { ...DAY_SHIFT, startMinute: 14 * 60, endMinute: 23 * 60 };
    expect(dayCloseAt('2026-12-07', TZ, late, 180)).toEqual(ist('2026-12-08', '02:00'));
    expect(dayCloseAt('2026-12-07', TZ, late, 60)).toEqual(ist('2026-12-08', '00:00'));
    expect(dayCloseAt('2026-12-07', TZ, late, 61)).toEqual(ist('2026-12-08', '00:01'));
  });

  it('closes an overnight shift on the next day, at its end plus the buffer', () => {
    expect(dayCloseAt('2026-12-07', TZ, NIGHT_SHIFT, 180)).toEqual(ist('2026-12-08', '09:00'));
    expect(dayCloseAt('2026-12-07', TZ, NIGHT_SHIFT, 0)).toEqual(ist('2026-12-08', '06:00'));
  });

  it('closes at local midnight without a shift', () => {
    expect(dayCloseAt('2026-12-07', TZ, null, 180)).toEqual(ist('2026-12-08', '00:00'));
    expect(dayCloseAt('2026-12-07', 'America/New_York', null, 0)).toEqual(new Date('2026-12-08T05:00:00Z'));
  });

  it('marks the buffer edge: open one minute before the close, closed at it', () => {
    const closesAt = dayCloseAt('2026-12-07', TZ, NIGHT_SHIFT, 180);
    const at = (time: string) => computeAttendanceDay(day({ shift: NIGHT_SHIFT, closed: ist('2026-12-08', time) >= closesAt })).record;
    expect(at('08:59')).toBe(false);
    expect(at('09:00')).toBe(true);
  });
});

describe('dayFinalizesAt', () => {
  it('is local midnight once the date is older than the window', () => {
    const closesAt = dayCloseAt('2026-12-07', TZ, DAY_SHIFT, 180);
    expect(dayFinalizesAt('2026-12-07', TZ, closesAt, 7)).toEqual(ist('2026-12-15', '00:00'));
    expect(dayFinalizesAt('2026-12-07', TZ, closesAt, 1)).toEqual(ist('2026-12-09', '00:00'));
  });

  it('is never before the day closes', () => {
    expect(dayFinalizesAt('2026-12-07', TZ, ist('2026-12-09', '06:00'), 1)).toEqual(ist('2026-12-09', '06:00'));
    expect(dayFinalizesAt('2026-12-07', TZ, ist('2026-12-08', '23:59'), 1)).toEqual(ist('2026-12-09', '00:00'));
  });
});

describe('activeOnDate', () => {
  it('counts an open period from the date it started', () => {
    const open = [{ startedOn: '2026-12-07', endedOn: null }];
    expect(activeOnDate(open, '2026-12-06')).toBe(false);
    expect(activeOnDate(open, '2026-12-07')).toBe(true);
    expect(activeOnDate(open, '2027-01-01')).toBe(true);
  });

  it('never counts a user without periods (never activated)', () => {
    expect(activeOnDate([], '2026-12-08')).toBe(false);
  });

  it('stops counting on the date a period ended', () => {
    const closed = [{ startedOn: '2026-12-01', endedOn: '2026-12-07' }];
    expect(activeOnDate(closed, '2026-11-30')).toBe(false);
    expect(activeOnDate(closed, '2026-12-06')).toBe(true);
    expect(activeOnDate(closed, '2026-12-07')).toBe(false);
  });

  it('does not count a period that started and ended on the same date', () => {
    expect(activeOnDate([{ startedOn: '2026-12-07', endedOn: '2026-12-07' }], '2026-12-07')).toBe(false);
  });

  it('counts every period and none of the three gaps between four of them', () => {
    const periods = [
      { startedOn: '2026-01-01', endedOn: '2026-02-01' },
      { startedOn: '2026-03-01', endedOn: '2026-04-01' },
      { startedOn: '2026-05-01', endedOn: '2026-06-01' },
      { startedOn: '2026-07-01', endedOn: null },
    ];
    const counted = ['2026-01-01', '2026-01-31', '2026-03-01', '2026-03-31', '2026-05-15', '2026-07-01', '2027-01-01'];
    const gaps = ['2025-12-31', '2026-02-01', '2026-02-28', '2026-04-01', '2026-04-30', '2026-06-01', '2026-06-30'];
    expect(counted.filter((date) => !activeOnDate(periods, date))).toEqual([]);
    expect(gaps.filter((date) => activeOnDate(periods, date))).toEqual([]);
  });
});

describe('fullDayLeaveCovers', () => {
  const leave = { startDate: '2026-12-07', endDate: '2026-12-09', startDayPart: 'FULL' as const, endDayPart: 'FULL' as const };

  it('covers every date of a full-day leave, and nothing outside it', () => {
    expect(fullDayLeaveCovers(leave, '2026-12-06')).toBe(false);
    expect(['2026-12-07', '2026-12-08', '2026-12-09'].map((date) => fullDayLeaveCovers(leave, date))).toEqual([true, true, true]);
    expect(fullDayLeaveCovers(leave, '2026-12-10')).toBe(false);
  });

  it('leaves half-day start and end dates to deliverable 10, keeping the days between', () => {
    const halves = { ...leave, startDayPart: 'SECOND_HALF' as const, endDayPart: 'FIRST_HALF' as const };
    expect(['2026-12-07', '2026-12-08', '2026-12-09'].map((date) => fullDayLeaveCovers(halves, date))).toEqual([false, true, false]);
    expect(fullDayLeaveCovers({ ...leave, endDate: '2026-12-07', startDayPart: 'FIRST_HALF', endDayPart: 'FIRST_HALF' }, '2026-12-07')).toBe(false);
  });
});

describe('workDateForCheckIn', () => {
  const shifts = (byDate: Record<string, ShiftTiming>) => (date: string) => byDate[date] ?? null;

  it('is the local date in the site timezone', () => {
    expect(workDateForCheckIn(new Date('2026-12-06T20:00:00Z'), TZ, shifts({}))).toBe('2026-12-07');
  });

  it('puts a late check-in inside the previous night shift on the date it started', () => {
    expect(workDateForCheckIn(ist('2026-12-08', '00:30'), TZ, shifts({ '2026-12-07': NIGHT_SHIFT }))).toBe('2026-12-07');
    expect(workDateForCheckIn(ist('2026-12-08', '05:59'), TZ, shifts({ '2026-12-07': NIGHT_SHIFT }))).toBe('2026-12-07');
    expect(workDateForCheckIn(ist('2026-12-08', '06:00'), TZ, shifts({ '2026-12-07': NIGHT_SHIFT }))).toBe('2026-12-08');
  });

  it('keeps an early check-in for today’s shift on today', () => {
    const early = { ...DAY_SHIFT, startMinute: 7 * 60, endMinute: 15 * 60 };
    const byDate = shifts({ '2026-12-07': NIGHT_SHIFT, '2026-12-08': early });
    expect(workDateForCheckIn(ist('2026-12-08', '05:00'), TZ, byDate)).toBe('2026-12-08');
    expect(workDateForCheckIn(ist('2026-12-08', '04:59'), TZ, byDate)).toBe('2026-12-07');
  });
});

describe('flexible shift duration', () => {
  const shift = { ...DAY_SHIFT, flexWindowMinutes: 0 };
  it('moves the finish with the first punch and deducts a break only once', () => {
    const punches = [punch('IN', '11:00'), punch('OUT', '14:00'), punch('IN', '15:00'), punch('OUT', '20:00')];
    expect(computeAttendanceDay(day({ shift, punches }))).toMatchObject({ workedMinutes: 480, lateMinutes: 0, earlyOutMinutes: 0, status: 'PRESENT' });
    expect(computeAttendanceDay(day({ shift: { ...shift, endMinute: 19 * 60 }, punches }))).toMatchObject({ workedMinutes: 480, earlyOutMinutes: 60 });
  });

  it('applies grace after the latest start, custom half days and overtime', () => {
    const window = { ...shift, flexWindowMinutes: 120, halfDayPercent: 75 };
    const calculate = (start: string, end: string) => computeAttendanceDay(day({ shift: window, punches: [punch('IN', start), punch('OUT', end)] }));
    expect(calculate('11:10', '17:10')).toMatchObject({ lateMinutes: 0, status: 'HALF_DAY', earlyOutMinutes: 180 });
    expect(calculate('11:11', '21:11')).toMatchObject({ lateMinutes: 11, overtimeMinutes: 30, earlyOutMinutes: 0 });
  });

  it('allows checkout across midnight and closes after sixteen hours', () => {
    expect(dayCloseAt('2026-12-07', TZ, shift, 180, ist('2026-12-07', '22:00'))).toEqual(ist('2026-12-08', '14:00'));
    expect(computeAttendanceDay(day({ shift, punches: [punch('IN', '22:00'), punch('OUT', '07:00', '2026-12-08')] }))).toMatchObject({ workedMinutes: 480 });
  });
});
