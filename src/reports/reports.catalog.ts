
/**
 * The catalog of standard reports the read endpoints and the exporter serve (PROJECT_SPEC.md Section 8.8,
 * docs/API.md "Reports"). A report is a fixed set of columns over the tenant's data; the params are ids,
 * calendar dates, and enums only, so they are safe to store on the export row and to audit.
 */
export const REPORT_TYPES = [
  'attendance-register',
  'late-early',
  'overtime',
  'leave-balances',
  'task-completion',
  'overdue-tasks',
  'timesheet-utilization',
] as const;
export type ReportType = (typeof REPORT_TYPES)[number];

/** The longest report window: a full year. */
export const MAX_REPORT_DAYS = 366;

export interface ReportColumns {
  /** The headers, CSV and XLSX columns and the PDF table head, in display order. */
  headers: string[];
  /** The keys an export request may carry in params. Anything else is a 400. */
  paramKeys: string[];
}

export const REPORT_COLUMNS: Record<ReportType, ReportColumns> = {
  'attendance-register': { headers: ['Work date', 'Person', 'Status', 'Check-in', 'Check-out', 'Worked (min)', 'Late (min)', 'Early out (min)', 'Overtime (min)', 'Break (min)', 'Shift type', 'Required (min)', 'Short (min)', 'Expected checkout', 'Completion (%)'], paramKeys: ['from', 'to', 'userId', 'siteId'] },
  'late-early': { headers: ['Person', 'Late (min)', 'Early out (min)'], paramKeys: ['from', 'to'] },
  'overtime': { headers: ['Person', 'Overtime (min)'], paramKeys: ['from', 'to'] },
  'leave-balances': { headers: ['Person', 'Leave type', 'Year', 'Balance (days)', 'Used (days)', 'Remaining (days)'], paramKeys: ['year'] },
  'task-completion': { headers: ['Person', 'Completed in window', 'Open', 'Completion rate'], paramKeys: ['from', 'to'] },
  'overdue-tasks': { headers: ['Task', 'Assignee', 'Priority', 'Due', 'Days overdue'], paramKeys: [] },
  'timesheet-utilization': { headers: ['Person', 'Task', 'Approved (min)'], paramKeys: ['from', 'to'] },
};

export function isReportType(value: unknown): value is ReportType {
  return typeof value === 'string' && (REPORT_TYPES as readonly string[]).includes(value);
}

/**
 * Validates an export's params against the report: the keys must be ones the report knows, the calendar
 * dates must be sensible, and a window must not exceed MAX_REPORT_DAYS days. Returns field errors.
 */
export function reportParamErrors(type: ReportType, params: Record<string, unknown>): { field: string; messages: string[] }[] {
  const columns = REPORT_COLUMNS[type];
  const errors: { field: string; messages: string[] }[] = [];
  const known = new Set(columns.paramKeys);
  for (const key of Object.keys(params ?? {})) {
    if (!known.has(key)) {
      errors.push({ field: `params.${key}`, messages: [`Not a parameter of the ${type} report.`] });
    }
  }
  const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
  if (known.has('from') && known.has('to')) {
    const from = params.from as string | undefined;
    const to = params.to as string | undefined;
    if (from !== undefined && !isDate(from)) errors.push({ field: 'params.from', messages: ['A calendar date, YYYY-MM-DD.'] });
    if (to !== undefined && !isDate(to)) errors.push({ field: 'params.to', messages: ['A calendar date, YYYY-MM-DD.'] });
    if (isDate(from) && isDate(to) && to < from) {
      errors.push({ field: 'params.to', messages: ['Must be on or after from.'] });
    } else if (isDate(from) && isDate(to)) {
      const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1;
      if (days > MAX_REPORT_DAYS) {
        errors.push({ field: 'params.to', messages: [`The window can cover at most ${MAX_REPORT_DAYS} days.`] });
      }
    }
  }
  if (known.has('year')) {
    const year = params.year;
    if (year !== undefined && !(typeof year === 'number' && year >= 2000 && year <= 2100)) {
      errors.push({ field: 'params.year', messages: ['A whole year, 2000 to 2100.'] });
    }
  }
  if (known.has('userId') && params.userId !== undefined && !isUUIDish(params.userId)) {
    errors.push({ field: 'params.userId', messages: ['A user id (UUID).'] });
  }
  if (known.has('siteId') && params.siteId !== undefined && !isUUIDish(params.siteId)) {
    errors.push({ field: 'params.siteId', messages: ['A site id (UUID).'] });
  }
  return errors;
}

function isUUIDish(value: unknown): boolean {
  return typeof value === 'string' && /^\d{8}-\d{4}-\d{4}-\d{4}-\d{12}$/i.test(value);
}

/** The default report window when from and to are not given: the current month to today, like the utilization report. */
export function defaultReportWindow(today: string): { from: string; to: string } {
  return { from: `${today.slice(0, 8)}01`, to: today };
}
