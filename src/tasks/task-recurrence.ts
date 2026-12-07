import rrule from 'rrule';
import { addDays, localDate, zonedInstant } from '../common/timezone.js';
import { TASK_RECURRENCE_HORIZON_DAYS, TASK_RECURRENCE_MAX_COUNT, TASK_RECURRENCE_MAX_INTERVAL } from './task-rules.js';

const { RRule, rrulestr } = rrule;
type RRuleInstance = InstanceType<typeof RRule>;

export interface RecurrenceRuleInput {
  rule: string;
  timeZone: string;
  startAt: Date | null;
  dueAt: Date | null;
  createdAt: Date;
}

export interface RecurrenceOccurrence {
  date: string;
  dueAt: Date | null;
  startAt: Date | null;
}

const ALLOWED_PARTS = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'BYMONTHDAY', 'COUNT', 'UNTIL']);
const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];
const MAX_RULE_LENGTH = 200;
const MAX_OCCURRENCES_PER_HORIZON = 31;

export function recurrenceStart(rule: string, timeZone: string, firstAt: Date): Date {
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format(firstAt);
  } catch {
    throw new RecurrenceRuleError('Use a valid IANA timezone.');
  }
  const normalized = normalizeRule(rule);
  const parts = validateRuleParts(normalized);
  const firstDate = localDate(firstAt, timeZone);
  const firstMinute = localMinute(firstAt, timeZone);
  const dtstart = wallDate(firstDate, firstMinute);
  const options = { dtstart, tzid: 'UTC' };
  let parsed: RRuleInstance;
  try {
    const value = rrulestr(normalized, options);
    if (!(value instanceof RRule)) {
      throw new Error('Use one RRULE, not a recurrence set.');
    }
    parsed = value;
  } catch (error) {
    throw new RecurrenceRuleError(error instanceof Error ? error.message : 'Invalid recurrence rule.');
  }
  validateParsed(parsed, parts);
  if (parsed.after(dtstart, false) === null) {
    throw new RecurrenceRuleError('The recurrence rule must include at least one occurrence after its start.');
  }
  return dtstart;
}

export function recurrenceOccurrences(input: RecurrenceRuleInput, through: Date, options: { afterDate?: string | null; maximum?: number } = {}): RecurrenceOccurrence[] {
  const firstAt = input.dueAt ?? input.startAt ?? input.createdAt;
  const dtstart = recurrenceStart(input.rule, input.timeZone, firstAt);
  const rule = rrulestr(normalizeRule(input.rule), { dtstart, tzid: 'UTC' });
  if (!(rule instanceof RRule)) {
    throw new RecurrenceRuleError('Use one RRULE, not a recurrence set.');
  }
  const firstDate = localDate(firstAt, input.timeZone);
  const horizonDate = addDays(localDate(through, input.timeZone), TASK_RECURRENCE_HORIZON_DAYS);
  const horizon = wallDate(horizonDate, 23 * 60 + 59);
  const maximum = Math.min(options.maximum ?? MAX_OCCURRENCES_PER_HORIZON, MAX_OCCURRENCES_PER_HORIZON);
  const searchFrom = wallDate(options.afterDate ? addDays(options.afterDate, 1) : firstDate, localMinute(firstAt, input.timeZone));
  const wallOccurrences = rule.between(searchFrom, horizon, true).slice(0, maximum + 1);
  if (wallOccurrences.length > maximum) {
    throw new RecurrenceRuleError(`The recurrence exceeds ${maximum} occurrences in the generation window.`);
  }
  return wallOccurrences
    .filter((wall) => {
      const date = wall.toISOString().slice(0, 10);
      return (!options.afterDate || date > options.afterDate) && date > firstDate;
    })
    .map((wall) => {
      const date = wall.toISOString().slice(0, 10);
      const minute = wall.getUTCHours() * 60 + wall.getUTCMinutes();
      const dueAt = input.dueAt === null ? null : zonedInstant(date, minute, input.timeZone);
      const startAt = input.startAt === null ? null : zonedInstant(addDays(date, calendarDayDifference(localDate(firstAt, input.timeZone), localDate(input.startAt, input.timeZone))), localMinute(input.startAt, input.timeZone), input.timeZone);
      return { date, dueAt, startAt };
    });
}

export class RecurrenceRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecurrenceRuleError';
  }
}

function normalizeRule(raw: string): string {
  const value = raw.trim().replace(/^RRULE:/i, '');
  if (!value || value.length > MAX_RULE_LENGTH || /[\r\n]/.test(value)) {
    throw new RecurrenceRuleError(`Use one RRULE of at most ${MAX_RULE_LENGTH} characters.`);
  }
  return value;
}

function validateRuleParts(rule: string): Map<string, string> {
  const seen = new Set<string>();
  const parts = new Map<string, string>();
  for (const component of rule.split(';')) {
    const separator = component.indexOf('=');
    if (separator < 1) {
      throw new RecurrenceRuleError('Each recurrence part must be KEY=VALUE.');
    }
    const key = component.slice(0, separator).toUpperCase();
    if (!ALLOWED_PARTS.has(key)) {
      throw new RecurrenceRuleError(`The recurrence part ${key} is not supported.`);
    }
    if (key === 'UNTIL' && valueHasDateTimeWithoutZone(component.slice(separator + 1))) {
      throw new RecurrenceRuleError('UNTIL timestamps must be UTC.');
    }
    if (seen.has(key)) {
      throw new RecurrenceRuleError(`The recurrence part ${key} may appear only once.`);
    }
    seen.add(key);
    const value = component.slice(separator + 1);
    if (!/^[A-Z0-9,+-]+$/i.test(value)) {
      throw new RecurrenceRuleError(`The recurrence part ${key} has an invalid value.`);
    }
    parts.set(key, value);
  }
  return parts;
}

function validateParsed(rule: RRuleInstance, parts: ReadonlyMap<string, string>): void {
  const options = rule.origOptions;
  if (!parts.has('FREQ') || options.freq === undefined || !/^(DAILY|WEEKLY|MONTHLY)$/i.test(parts.get('FREQ') ?? '')) {
    throw new RecurrenceRuleError('FREQ must be DAILY, WEEKLY, or MONTHLY.');
  }
  if (parts.has('INTERVAL') && !/^\d+$/.test(parts.get('INTERVAL') ?? '')) {
    throw new RecurrenceRuleError('INTERVAL must be a whole number.');
  }
  if (parts.has('INTERVAL') && options.interval !== Number(parts.get('INTERVAL'))) {
    throw new RecurrenceRuleError('INTERVAL is invalid.');
  }
  if (parts.has('COUNT') && !/^\d+$/.test(parts.get('COUNT') ?? '')) {
    throw new RecurrenceRuleError('COUNT must be a whole number.');
  }
  if (parts.has('COUNT') && options.count !== Number(parts.get('COUNT'))) {
    throw new RecurrenceRuleError('COUNT is invalid.');
  }
  if (parts.has('BYMONTHDAY') && !/^\d+(?:,\d+)*$/.test(parts.get('BYMONTHDAY') ?? '')) {
    throw new RecurrenceRuleError('BYMONTHDAY values must be whole numbers.');
  }
  if (parts.has('BYMONTHDAY') && !parts.get('BYMONTHDAY')!.split(',').map(Number).every((day) => options.bymonthday === day || (Array.isArray(options.bymonthday) && options.bymonthday.includes(day)))) {
    throw new RecurrenceRuleError('BYMONTHDAY is invalid.');
  }
  const interval = options.interval ?? 1;
  if (!Number.isInteger(interval) || interval < 1 || interval > TASK_RECURRENCE_MAX_INTERVAL) {
    throw new RecurrenceRuleError(`INTERVAL must be from 1 to ${TASK_RECURRENCE_MAX_INTERVAL}.`);
  }
  if (options.count !== undefined && (options.count === null || options.count < 1 || options.count > TASK_RECURRENCE_MAX_COUNT)) {
    throw new RecurrenceRuleError(`COUNT must be from 1 to ${TASK_RECURRENCE_MAX_COUNT}.`);
  }
  if (options.count != null && options.until != null) {
    throw new RecurrenceRuleError('COUNT and UNTIL cannot be combined.');
  }
  if (parts.has('UNTIL') && options.until == null) {
    throw new RecurrenceRuleError('UNTIL must be a valid date or UTC timestamp.');
  }
  if (options.until != null && (!/^\d{8}(?:T\d{6}Z)?$/i.test(parts.get('UNTIL') ?? '') || Number.isNaN(options.until.getTime()))) {
    throw new RecurrenceRuleError('UNTIL must be a valid date or UTC timestamp.');
  }
  if (options.freq === RRule.WEEKLY && parts.has('BYDAY')) {
    const days = parts.get('BYDAY')!.split(',');
    if (days.some((day) => !WEEKDAYS.includes(day))) {
      throw new RecurrenceRuleError('Weekly BYDAY accepts weekday names without ordinals.');
    }
  } else if (parts.has('BYDAY')) {
    throw new RecurrenceRuleError('BYDAY is supported only for weekly recurrence.');
  }
  if (options.freq === RRule.MONTHLY && parts.has('BYMONTHDAY')) {
    const days = parts.get('BYMONTHDAY')!.split(',').map(Number);
    if (days.some((day) => !Number.isInteger(day) || day < 1 || day > 28)) {
      throw new RecurrenceRuleError('Monthly BYMONTHDAY values must be from 1 to 28.');
    }
  } else if (parts.has('BYMONTHDAY')) {
    throw new RecurrenceRuleError('BYMONTHDAY is supported only for monthly recurrence.');
  }
}

function calendarDayDifference(from: string, to: string): number {
  const [fromYear, fromMonth, fromDay] = from.split('-').map(Number);
  const [toYear, toMonth, toDay] = to.split('-').map(Number);
  return (Date.UTC(toYear, toMonth - 1, toDay) - Date.UTC(fromYear, fromMonth - 1, fromDay)) / (24 * 60 * 60_000);
}

function valueHasDateTimeWithoutZone(value: string): boolean {
  return /^\d{8}T\d{6}(?:[^Z]|$)$/i.test(value);
}

function localMinute(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const value = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return value('hour') * 60 + value('minute');
}

function wallDate(date: string, minute: number): Date {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day, Math.floor(minute / 60), minute % 60));
}
