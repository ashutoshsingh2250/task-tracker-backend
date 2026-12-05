import { describe, expect, it } from 'vitest';
import { computeAttendanceDay, type DayInput, type ShiftTiming, shiftWindow, workDateForCheckIn } from './attendance-day.js';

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
  regularizationPending: false,
  ...overrides,
});
const punch = (type: 'IN' | 'OUT', time: string, date = '2026-12-07') => ({ type, serverTime: ist(date, time) });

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

  it('without punches is LEAVE, HOLIDAY, WEEKOFF, or ABSENT, in that order', () => {
    expect(computeAttendanceDay(day({ onLeave: true, holiday: true })).status).toBe('LEAVE');
    expect(computeAttendanceDay(day({ holiday: true })).status).toBe('HOLIDAY');
    expect(computeAttendanceDay(day({ workDate: '2026-12-05' })).status).toBe('WEEKOFF');
    expect(computeAttendanceDay(day({})).status).toBe('ABSENT');
    expect(computeAttendanceDay(day({ shift: null })).status).toBe('ABSENT');
  });

  it('is REGULARIZATION_PENDING while a request for the day is pending, whatever the punches', () => {
    expect(computeAttendanceDay(day({ regularizationPending: true })).status).toBe('REGULARIZATION_PENDING');
    expect(computeAttendanceDay(day({ regularizationPending: true, punches: [punch('IN', '09:00')] })).status).toBe(
      'REGULARIZATION_PENDING',
    );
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
