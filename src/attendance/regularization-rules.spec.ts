import { describe, expect, it } from 'vitest';
import type { ShiftTiming } from './attendance-day.js';
import { correctionTypeFits, proposedTimesProblem, proposedTimesRange, requestDateRefusal } from './regularization-rules.js';

const TZ = 'Asia/Kolkata';
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const DAY_SHIFT: ShiftTiming = { shiftId: 'day', startMinute: 540, endMinute: 1080, breakMinutes: 60, graceMinutes: 10, overtimeThresholdMinutes: 30, weeklyOff: [] };
const NIGHT_SHIFT: ShiftTiming = { ...DAY_SHIFT, shiftId: 'night', startMinute: 22 * 60, endMinute: 6 * 60 };
const punch = (type: 'IN' | 'OUT', time: string) => ({ type, occurredAt: ist('2026-12-07', time) });

describe('requestDateRefusal', () => {
  it('allows today back to today minus the window, inclusive', () => {
    expect(requestDateRefusal('2026-12-07', '2026-12-07', 7)).toBeNull();
    expect(requestDateRefusal('2026-11-30', '2026-12-07', 7)).toBeNull();
    expect(requestDateRefusal('2026-11-29', '2026-12-07', 7)).toBe('window-closed');
    expect(requestDateRefusal('2026-12-06', '2026-12-07', 1)).toBeNull();
    expect(requestDateRefusal('2026-12-05', '2026-12-07', 1)).toBe('window-closed');
  });

  it('refuses a future date', () => {
    expect(requestDateRefusal('2026-12-08', '2026-12-07', 7)).toBe('future');
  });

  it('counts across a month end', () => {
    expect(requestDateRefusal('2026-11-24', '2026-12-01', 7)).toBeNull();
    expect(requestDateRefusal('2026-11-23', '2026-12-01', 7)).toBe('window-closed');
  });
});

describe('proposedTimesRange', () => {
  it('is the local work date for a day shift, or no shift', () => {
    expect(proposedTimesRange('2026-12-07', TZ, DAY_SHIFT)).toEqual({ from: ist('2026-12-07', '00:00'), to: ist('2026-12-08', '00:00') });
    expect(proposedTimesRange('2026-12-07', TZ, null)).toEqual({ from: ist('2026-12-07', '00:00'), to: ist('2026-12-08', '00:00') });
  });

  it('reaches the end of an overnight shift the next morning', () => {
    expect(proposedTimesRange('2026-12-07', TZ, NIGHT_SHIFT)).toEqual({ from: ist('2026-12-07', '00:00'), to: ist('2026-12-08', '06:00') });
  });
});

describe('proposedTimesProblem', () => {
  const now = ist('2026-12-10', '12:00');
  const day = proposedTimesRange('2026-12-07', TZ, DAY_SHIFT);
  const night = proposedTimesRange('2026-12-07', TZ, NIGHT_SHIFT);

  it('accepts times on the work date, edges included', () => {
    expect(proposedTimesProblem(ist('2026-12-07', '09:00'), ist('2026-12-07', '18:00'), now, day)).toBeNull();
    expect(proposedTimesProblem(ist('2026-12-07', '00:00'), ist('2026-12-08', '00:00'), now, { ...day, to: ist('2026-12-08', '00:01') })).toMatch(/24 hours/);
    expect(proposedTimesProblem(ist('2026-12-07', '00:00'), ist('2026-12-07', '23:59'), now, day)).toBeNull();
  });

  it('refuses times off the work date', () => {
    expect(proposedTimesProblem(ist('2026-12-06', '23:59'), ist('2026-12-07', '18:00'), now, day)).toMatch(/work date/);
    expect(proposedTimesProblem(ist('2026-12-07', '22:00'), ist('2026-12-08', '02:00'), now, day)).toMatch(/work date/);
  });

  it('accepts an overnight shift into the next morning, up to its end', () => {
    expect(proposedTimesProblem(ist('2026-12-07', '22:00'), ist('2026-12-08', '06:00'), now, night)).toBeNull();
    expect(proposedTimesProblem(ist('2026-12-07', '22:00'), ist('2026-12-08', '06:01'), now, night)).toMatch(/work date/);
  });

  it('refuses out not after in, and a span of 24 hours or more', () => {
    expect(proposedTimesProblem(ist('2026-12-07', '18:00'), ist('2026-12-07', '18:00'), now, day)).toMatch(/after proposedIn/);
    expect(proposedTimesProblem(ist('2026-12-07', '18:00'), ist('2026-12-07', '09:00'), now, day)).toMatch(/after proposedIn/);
    const wide = { from: ist('2026-12-07', '00:00'), to: ist('2026-12-09', '00:00') };
    expect(proposedTimesProblem(ist('2026-12-07', '06:00'), ist('2026-12-08', '06:00'), now, wide)).toMatch(/24 hours/);
    expect(proposedTimesProblem(ist('2026-12-07', '06:00'), ist('2026-12-08', '05:59'), now, wide)).toBeNull();
  });

  it('refuses times in the future', () => {
    expect(proposedTimesProblem(ist('2026-12-07', '09:00'), ist('2026-12-07', '18:00'), ist('2026-12-07', '17:00'), day)).toMatch(/past/);
  });
});

describe('correctionTypeFits', () => {
  it('MISSED_BOTH needs a day without punches', () => {
    expect(correctionTypeFits('MISSED_BOTH', [])).toBe(true);
    expect(correctionTypeFits('MISSED_BOTH', [punch('OUT', '18:00')])).toBe(false);
  });

  it('MISSED_IN needs no check-in', () => {
    expect(correctionTypeFits('MISSED_IN', [])).toBe(true);
    expect(correctionTypeFits('MISSED_IN', [punch('OUT', '18:00')])).toBe(true);
    expect(correctionTypeFits('MISSED_IN', [punch('IN', '09:00')])).toBe(false);
  });

  it('MISSED_OUT needs a check-in still open after the last punch', () => {
    expect(correctionTypeFits('MISSED_OUT', [punch('IN', '09:00')])).toBe(true);
    expect(correctionTypeFits('MISSED_OUT', [punch('IN', '09:00'), punch('OUT', '13:00'), punch('IN', '14:00')])).toBe(true);
    expect(correctionTypeFits('MISSED_OUT', [punch('OUT', '18:00'), punch('IN', '09:00')])).toBe(false);
    expect(correctionTypeFits('MISSED_OUT', [])).toBe(false);
  });

  it('WRONG_TIMES needs at least one punch', () => {
    expect(correctionTypeFits('WRONG_TIMES', [punch('IN', '09:00'), punch('OUT', '18:00')])).toBe(true);
    expect(correctionTypeFits('WRONG_TIMES', [])).toBe(false);
  });
});
