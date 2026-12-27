import { addDays, zonedInstant } from '../common/timezone.js';
import { type DayPunch, type ShiftTiming, shiftWindow } from './attendance-day.js';
import { isOvernight } from './attendance-rules.js';

/**
 * Regularization request rules (docs/DECISIONS.md, "Regularization requests and approval") as pure
 * functions. The service loads the inputs; these decide.
 */

export const CORRECTION_TYPES = ['MISSED_IN', 'MISSED_OUT', 'WRONG_TIMES', 'MISSED_BOTH'] as const;
export type CorrectionTypeValue = (typeof CORRECTION_TYPES)[number];

export const REASON_MIN_LENGTH = 10;
export const REASON_MAX_LENGTH = 500;
export const REJECT_COMMENT_MIN_LENGTH = 3;
export const COMMENT_MAX_LENGTH = 500;
/** Open requests one user may have at a time: a month of days. */
export const MAX_OPEN_REQUESTS = 31;
/** Requests one user may create per local day (site timezone), whatever happens to them afterwards. */
export const MAX_REQUESTS_PER_DAY = 5;
/** Approved corrections of one user's date, superseded ones included. */
export const MAX_APPROVED_PER_DATE = 3;
const MAX_SPAN_MS = 24 * 3600_000;

export type RequestDateRefusal = 'future' | 'window-closed';

/** Whether a work date can be regularized today (both YYYY-MM-DD in the site's timezone). */
export function requestDateRefusal(workDate: string, today: string, windowDays: number): RequestDateRefusal | null {
  if (workDate > today) {
    return 'future';
  }
  return addDays(workDate, windowDays) < today ? 'window-closed' : null;
}

/**
 * The instants proposed times may fall in: the work date from its local midnight to the next, or for an
 * overnight shift up to the shift's end the next morning, if that is later.
 */
export function proposedTimesRange(workDate: string, timezone: string, shift: ShiftTiming | null, firstIn?: Date): { from: Date; to: Date } {
  const from = zonedInstant(workDate, 0, timezone);
  const midnight = zonedInstant(addDays(workDate, 1), 0, timezone);
  if (shift?.flexWindowMinutes != null && firstIn && firstIn >= from && firstIn < midnight) {
    return { from, to: new Date(firstIn.getTime() + 16 * 60 * 60_000) };
  }
  if (!shift || !isOvernight(shift.startMinute, shift.endMinute)) {
    return { from, to: midnight };
  }
  const end = shiftWindow(workDate, timezone, shift).end;
  return { from, to: end.getTime() > midnight.getTime() ? end : midnight };
}

/** What is wrong with the proposed times, as a sentence for the client, or null. */
export function proposedTimesProblem(proposedIn: Date, proposedOut: Date, now: Date, range: { from: Date; to: Date }): string | null {
  if (proposedOut.getTime() <= proposedIn.getTime()) {
    return 'proposedOut must be after proposedIn.';
  }
  if (proposedOut.getTime() - proposedIn.getTime() >= MAX_SPAN_MS) {
    return 'The proposed times must be less than 24 hours apart.';
  }
  if (proposedIn.getTime() < range.from.getTime() || proposedOut.getTime() > range.to.getTime()) {
    return 'Both times must be on the work date in the site timezone, or within an overnight shift that starts on it.';
  }
  if (proposedOut.getTime() > now.getTime()) {
    return 'Both times must be in the past.';
  }
  return null;
}

/**
 * Whether the correction type fits the day's counted punches: MISSED_BOTH needs none, MISSED_IN no check-in,
 * MISSED_OUT a check-in still open after the last punch, and WRONG_TIMES at least one punch.
 */
export function correctionTypeFits(type: CorrectionTypeValue, punches: readonly DayPunch[]): boolean {
  switch (type) {
    case 'MISSED_BOTH':
      return punches.length === 0;
    case 'MISSED_IN':
      return !punches.some((punch) => punch.type === 'IN');
    case 'MISSED_OUT':
      return endsOpen(punches);
    case 'WRONG_TIMES':
      return punches.length > 0;
  }
}

function endsOpen(punches: readonly DayPunch[]): boolean {
  let open = false;
  for (const punch of [...punches].sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())) {
    if (punch.type === 'IN') {
      open = true;
    } else if (open) {
      open = false;
    }
  }
  return open;
}
