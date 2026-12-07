import { describe, expect, it } from 'vitest';
import { accrualCreditedDays, dayDiff, dayPartCoverage, leaveCoversDate, rangeDays, rangesOverlap, type LeaveRange } from './leave-rules.js';

const range = (start: string, end: string, startDayPart: LeaveRange['startDayPart'] = 'FULL', endDayPart: LeaveRange['endDayPart'] = 'FULL') => ({
  startDate: start,
  endDate: end,
  startDayPart,
  endDayPart,
});

describe('leave-rules', () => {
  describe('dayDiff and daysBetween', () => {
    it('counts whole days between dates', () => {
      expect(dayDiff('2026-01-01', '2026-01-01')).toBe(0);
      expect(dayDiff('2026-01-01', '2026-01-05')).toBe(4);
      expect(dayDiff('2026-01-05', '2026-01-01')).toBe(-4);
    });

    it('counts full days strictly between the ends', () => {
      expect(rangeDays('2026-01-01', '2026-01-05', 'FULL', 'FULL')).toBe(5);
      expect(rangeDays('2026-01-01', '2026-01-01', 'FULL', 'FULL')).toBe(1);
    });
  });

  describe('rangeDays with half days', () => {
    it('counts a single half day as half', () => {
      expect(rangeDays('2026-01-01', '2026-01-01', 'FIRST_HALF', 'FIRST_HALF')).toBe(0.5);
      expect(rangeDays('2026-01-01', '2026-01-01', 'SECOND_HALF', 'SECOND_HALF')).toBe(0.5);
    });

    it('adds a half-day end to the full days in between', () => {
      // 1st full, 2nd full, 3rd full, 4th half = 3.5
      expect(rangeDays('2026-01-01', '2026-01-04', 'FULL', 'SECOND_HALF')).toBe(3.5);
    });

    it('adds both halves when start and end differ', () => {
      // 1st half, 2nd-3rd full, 4th half = 0.5 + 2 + 0.5 = 3
      expect(rangeDays('2026-01-01', '2026-01-04', 'FIRST_HALF', 'SECOND_HALF')).toBe(3);
    });

    it('rounds to a tenth', () => {
      expect(rangeDays('2026-01-01', '2026-01-01', 'FIRST_HALF', 'FIRST_HALF')).toBeCloseTo(0.5, 10);
    });

    it('is 0 when the range is backwards', () => {
      expect(rangeDays('2026-01-05', '2026-01-01', 'FULL', 'FULL')).toBe(0);
    });
  });

  describe('rangesOverlap', () => {
    it('detects a shared date', () => {
      expect(rangesOverlap('2026-01-01', '2026-01-05', '2026-01-04', '2026-01-08')).toBe(true);
      expect(rangesOverlap('2026-01-01', '2026-01-03', '2026-01-04', '2026-01-05')).toBe(false);
    });

    it('detects an identical range', () => {
      expect(rangesOverlap('2026-01-01', '2026-01-03', '2026-01-01', '2026-01-03')).toBe(true);
    });

    it('detects containment', () => {
      expect(rangesOverlap('2026-01-01', '2026-01-10', '2026-01-03', '2026-01-05')).toBe(true);
    });
  });

  describe('dayPartCoverage', () => {
    const leave = range('2026-01-01', '2026-01-05', 'FULL', 'SECOND_HALF');
    it('is NONE outside', () => {
      expect(dayPartCoverage(leave, '2025-12-31')).toBe('NONE');
      expect(dayPartCoverage(leave, '2026-01-06')).toBe('NONE');
    });
    it('is FULL for interior days', () => {
      expect(dayPartCoverage(leave, '2026-01-02')).toBe('FULL');
      expect(dayPartCoverage(leave, '2026-01-04')).toBe('FULL');
    });
    it('honours the start part', () => {
      expect(dayPartCoverage(leave, '2026-01-01')).toBe('FULL');
    });
    it('honours the end part', () => {
      expect(dayPartCoverage(leave, '2026-01-05')).toBe('SECOND_HALF');
    });
    it('is the single part when start and end coincide', () => {
      expect(dayPartCoverage(range('2026-01-01', '2026-01-01', 'FIRST_HALF', 'FIRST_HALF'), '2026-01-01')).toBe('FIRST_HALF');
    });
  });

  describe('leaveCoversDate', () => {
    it('covers an interior full day', () => {
      expect(leaveCoversDate(range('2026-01-01', '2026-01-05'), '2026-01-03')).toBe(true);
    });
    it('does not cover a half-day end date as a full day', () => {
      expect(leaveCoversDate(range('2026-01-01', '2026-01-05', 'FULL', 'SECOND_HALF'), '2026-01-05')).toBe(false);
    });
    it('covers a full start date', () => {
      expect(leaveCoversDate(range('2026-01-01', '2026-01-05', 'FULL', 'SECOND_HALF'), '2026-01-01')).toBe(true);
    });
    it('does not cover a date outside', () => {
      expect(leaveCoversDate(range('2026-01-01', '2026-01-05'), '2026-01-06')).toBe(false);
    });
  });

  describe('accrualCreditedDays', () => {
    it('ON_JOIN credits once in the join year', () => {
      expect(accrualCreditedDays({ accrual: 'ON_JOIN', accrualDays: 3, joinDate: '2026-03-01', asOfDate: '2026-03-01', year: 2026 })).toBe(3);
      expect(accrualCreditedDays({ accrual: 'ON_JOIN', accrualDays: 3, joinDate: '2025-03-01', asOfDate: '2026-03-01', year: 2026 })).toBe(0);
    });

    it('YEARLY credits once at the start of the year', () => {
      expect(accrualCreditedDays({ accrual: 'YEARLY', accrualDays: 15, joinDate: '2025-01-01', asOfDate: '2026-06-01', year: 2026 })).toBe(15);
      // joined after the year started: the year's credit already passed
      expect(accrualCreditedDays({ accrual: 'YEARLY', accrualDays: 15, joinDate: '2026-03-01', asOfDate: '2026-03-01', year: 2026 })).toBe(0);
      expect(accrualCreditedDays({ accrual: 'YEARLY', accrualDays: 15, joinDate: '2026-03-01', asOfDate: '2027-03-01', year: 2027 })).toBe(15);
    });

    it('MONTHLY credits for each month of the year up to asOfDate', () => {
      expect(accrualCreditedDays({ accrual: 'MONTHLY', accrualDays: 2, joinDate: '2025-01-01', asOfDate: '2026-03-15', year: 2026 })).toBe(6); // 3 months x 2
      expect(accrualCreditedDays({ accrual: 'MONTHLY', accrualDays: 0.5, joinDate: '2025-01-01', asOfDate: '2026-12-31', year: 2026 })).toBe(6); // 12 x 0.5
    });

    it('MONTHLY counts only months the user was joined in the join year', () => {
      // joined March 2026: January and February 2026 do not count, March..asOf do
      expect(accrualCreditedDays({ accrual: 'MONTHLY', accrualDays: 1, joinDate: '2026-03-01', asOfDate: '2026-05-01', year: 2026 })).toBe(3); // Mar, Apr, May
      expect(accrualCreditedDays({ accrual: 'MONTHLY', accrualDays: 1, joinDate: '2026-03-01', asOfDate: '2026-02-01', year: 2026 })).toBe(0);
    });
  });
});
