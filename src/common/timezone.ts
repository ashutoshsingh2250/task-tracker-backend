/**
 * UTC or an Area/Location name from the IANA database, spelled as the database spells it.
 * Intl.supportedValuesOf lists only ICU's canonical names (Asia/Calcutta, not Asia/Kolkata), so ask the
 * formatter. The formatter also takes lowercase names and ICU-only abbreviations such as IST, so the shape
 * is checked first.
 */
export function isIanaTimezone(timezone: string): boolean {
  if (timezone !== 'UTC' && !/^[A-Z][A-Za-z_-]*(?:\/[A-Z0-9][A-Za-z0-9_+-]*)+$/.test(timezone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/** The calendar date (YYYY-MM-DD) at this instant in an IANA timezone. */
export function localDate(at: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

/** Minutes after local midnight at this instant in an IANA timezone. */
export function localMinuteOfDay(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return value('hour') * 60 + value('minute');
}

/** The timezone's offset from UTC at this instant, in milliseconds. */
function offsetMs(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(value('year'), value('month') - 1, value('day'), value('hour'), value('minute'), value('second'));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

/**
 * The instant of a local date and minute in an IANA timezone. A local time skipped by a daylight-saving
 * change resolves to the instant after the gap; a repeated one to the first occurrence.
 */
export function zonedInstant(date: string, minute: number, timezone: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  const wall = Date.UTC(year, month - 1, day, 0, minute);
  const before = offsetMs(new Date(wall - DAY_MS), timezone);
  const after = offsetMs(new Date(wall + DAY_MS), timezone);
  const valid = [wall - before, wall - after].filter((at) => offsetMs(new Date(at), timezone) === wall - at).sort((a, b) => a - b);
  return new Date(valid[0] ?? wall - before);
}

const DAY_MS = 24 * 3600_000;

/** The calendar date `days` after (or before) a YYYY-MM-DD date. */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Monday-first weekday of a YYYY-MM-DD date. */
export function weekdayOf(date: string): 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN' {
  const [year, month, day] = date.split('-').map(Number);
  return (['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const)[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
}
