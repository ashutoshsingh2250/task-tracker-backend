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
