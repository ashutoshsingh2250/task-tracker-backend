import type { TaskStatusCategory } from '../generated/prisma/client.js';

/** Limits for deliverable 9a (docs/DECISIONS.md, "Tasks core (deliverable 9a)"). Lengths count Unicode code points, as Postgres does. */
export const TITLE_MAX_LENGTH = 200;
export const DESCRIPTION_MAX_LENGTH = 5000;
export const STATUS_NAME_MAX_LENGTH = 50;
export const MAX_ACTIVE_STATUSES = 20;
export const MAX_SUBTASKS = 50;
export const MAX_TASKS_PER_DAY = 100;
export const SEARCH_MAX_LENGTH = 100;
export const DEFAULT_BOARD_COLUMN_SIZE = 20;

// ------------------------------------------------------------------- comments and attachments (deliverable 9b)

export const COMMENT_BODY_MAX_LENGTH = 5000;
export const COMMENT_RATE_LIMIT_PER_MINUTE = 10;
export const MAX_ATTACHMENTS_PER_TASK = 20;
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024; // 25 MB
export const TASK_RECURRENCE_MAX_INTERVAL = 30;
export const TASK_RECURRENCE_MAX_COUNT = 1000;
export const TASK_RECURRENCE_HORIZON_DAYS = 30;
export const TASK_RECURRENCE_REMINDER_EVERY_MS = 15 * 60_000;
export const TASK_RECURRENCE_SERIES_BATCH_SIZE = 100;
export const TASK_OVERDUE_SWEEP_BATCH_SIZE = 100;

/** Board keys start STEP apart; a new key goes halfway between its neighbours until they are closer than MIN_GAP. */
export const SORT_KEY_STEP = 1024;
export const MIN_SORT_KEY_GAP = 1e-6;

export const TASK_PRIORITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;
export type TaskPriorityValue = (typeof TASK_PRIORITIES)[number];

export const STATUS_CATEGORIES = ['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE'] as const;

/** Seeded in every tenant by tenant:create, and backfilled by roles:sync. Tenants rename them freely. */
export const DEFAULT_STATUSES: readonly { name: string; category: TaskStatusCategory }[] = [
  { name: 'To do', category: 'TODO' },
  { name: 'In progress', category: 'IN_PROGRESS' },
  { name: 'In review', category: 'REVIEW' },
  { name: 'Done', category: 'DONE' },
];

/** A tenant always keeps at least one live status in each of these categories. */
export const REQUIRED_CATEGORIES: readonly TaskStatusCategory[] = ['TODO', 'DONE'];

const TAB = 9;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

function isControl(code: number): boolean {
  return code < 32 || code === 127;
}

/** Any C0 control character or DEL; with allowLines, tabs and line breaks are fine. */
function hasControl(value: string, allowLines: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isControl(code) && !(allowLines && (code === TAB || code === LINE_FEED || code === CARRIAGE_RETURN))) {
      return true;
    }
  }
  return false;
}

export function codePointLength(value: string): number {
  return [...value].length;
}

/** The trimmed title, or why it is not allowed. Plain text on one line. */
export function checkTitle(raw: string): { value: string } | { problem: string } {
  const value = raw.trim();
  if (value.length === 0) {
    return { problem: 'Enter a title.' };
  }
  if (codePointLength(value) > TITLE_MAX_LENGTH) {
    return { problem: `Use at most ${TITLE_MAX_LENGTH} characters.` };
  }
  if (hasControl(value, false)) {
    return { problem: 'Use plain text on one line.' };
  }
  return { value };
}

/** The description as given (null when empty), or why it is not allowed. Plain text; line breaks and tabs are kept. */
export function checkDescription(raw: string | null): { value: string | null } | { problem: string } {
  if (raw === null || raw.trim().length === 0) {
    return { value: null };
  }
  if (codePointLength(raw) > DESCRIPTION_MAX_LENGTH) {
    return { problem: `Use at most ${DESCRIPTION_MAX_LENGTH} characters.` };
  }
  if (hasControl(raw, true)) {
    return { problem: 'Use plain text.' };
  }
  return { value: raw };
}

export function checkStatusName(raw: string): { value: string } | { problem: string } {
  const value = raw.trim();
  if (value.length === 0) {
    return { problem: 'Enter a name.' };
  }
  if (codePointLength(value) > STATUS_NAME_MAX_LENGTH) {
    return { problem: `Use at most ${STATUS_NAME_MAX_LENGTH} characters.` };
  }
  if (hasControl(value, false)) {
    return { problem: 'Use plain text on one line.' };
  }
  return { value };
}

/** dueAt may not be before startAt. Either may be unset. */
export function datesInOrder(startAt: Date | null, dueAt: Date | null): boolean {
  return startAt === null || dueAt === null || dueAt.getTime() >= startAt.getTime();
}

/**
 * The board key for a task placed between two neighbours: `previous` is the key of the task it goes after
 * (null at the top), `next` the key of the task that follows (null at the end). Null means the neighbours are
 * too close, and the column must be rebalanced first. Keys are always positive.
 */
export function sortKeyBetween(previous: number | null, next: number | null): number | null {
  if (previous === null && next === null) {
    return SORT_KEY_STEP;
  }
  if (next === null) {
    return previous! + SORT_KEY_STEP;
  }
  const low = previous ?? 0;
  const key = (low + next) / 2;
  if (next - low < 2 * MIN_SORT_KEY_GAP || key <= low || key >= next) {
    return null;
  }
  return key;
}

/** The keys a rebalanced column gets, in board order: STEP apart from STEP. */
export function rebalancedKeys(count: number): number[] {
  return Array.from({ length: count }, (_, index) => (index + 1) * SORT_KEY_STEP);
}

/** Entering a DONE status sets completedAt (kept when moving between DONE statuses); leaving one clears it. */
export function completedAtAfter(from: TaskStatusCategory, to: TaskStatusCategory, completedAt: Date | null, now: Date): Date | null {
  if (to !== 'DONE') {
    return null;
  }
  return from === 'DONE' ? (completedAt ?? now) : now;
}

/** Overdue: due in the past and not in a DONE status. */
export function isOverdue(dueAt: Date | null, category: TaskStatusCategory, now: Date): boolean {
  return dueAt !== null && dueAt.getTime() < now.getTime() && category !== 'DONE';
}

/**
 * Whether the live statuses still have one TODO and one DONE after a change. `statuses` are the live statuses
 * after the change. Returns the first category left without a status.
 */
export function missingRequiredCategory(statuses: readonly { category: TaskStatusCategory }[]): TaskStatusCategory | null {
  return REQUIRED_CATEGORIES.find((category) => !statuses.some((status) => status.category === category)) ?? null;
}

/** A task's fields as activity and audit see them: ids, enums, and dates as values; text fields by name only. */
export interface TaskFields {
  title: string;
  description: string | null;
  statusId: string;
  priority: string;
  assigneeId: string | null;
  parentId: string | null;
  startAt: Date | null;
  dueAt: Date | null;
  completedAt: Date | null;
  recurrenceRule: string | null;
  recurrenceTimeZone: string | null;
  recurrenceSourceId: string | null;
  recurrenceDate: Date | null;
  sortOrder: number;
  deletedAt: Date | null;
}

const VALUE_FIELDS = ['statusId', 'priority', 'assigneeId', 'parentId', 'startAt', 'dueAt', 'completedAt', 'recurrenceRule', 'recurrenceTimeZone', 'recurrenceSourceId', 'recurrenceDate', 'deletedAt'] as const;
const NAME_ONLY_FIELDS = ['title', 'description', 'sortOrder'] as const;

/** One changed field. Text and the board key are named without values, so no title or description is stored. */
export interface FieldChange {
  field: string;
  from?: string | null;
  to?: string | null;
}

function valueOf(value: string | Date | null): string | null {
  return value instanceof Date ? value.toISOString() : value;
}

export function fieldChanges(before: TaskFields, after: TaskFields): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of VALUE_FIELDS) {
    const from = valueOf(before[field]);
    const to = valueOf(after[field]);
    if (from !== to) {
      changes.push({ field, from, to });
    }
  }
  for (const field of NAME_ONLY_FIELDS) {
    if (before[field] !== after[field]) {
      changes.push({ field });
    }
  }
  return changes;
}

/** The values a new task starts with, as changes from nothing. */
export function initialChanges(task: TaskFields): FieldChange[] {
  const changes: FieldChange[] = [];
  for (const field of VALUE_FIELDS) {
    const to = valueOf(task[field]);
    if (to !== null) {
      changes.push({ field, from: null, to });
    }
  }
  changes.push({ field: 'title' });
  if (task.description !== null) {
    changes.push({ field: 'description' });
  }
  return changes;
}

/** A search term for ILIKE ... ESCAPE '\', matching the term anywhere and treating %, _, and \ as plain characters. */
export function containsPattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}

type CursorValue = string | number | boolean | null;

export function encodeListCursor(values: readonly CursorValue[]): string {
  return Buffer.from(JSON.stringify(values)).toString('base64url');
}

/** The cursor's values, or null if it is not one this list made. `shape` gives the type of each position; 'date?' allows null. */
export function decodeListCursor(cursor: string, shape: readonly ('string' | 'uuid' | 'number' | 'boolean' | 'date' | 'date?')[]): CursorValue[] | null {
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== shape.length) {
    return null;
  }
  const items = value as unknown[];
  const fits = shape.every((type, index) => {
    const item = items[index];
    switch (type) {
      case 'string':
        return typeof item === 'string';
      case 'uuid':
        return typeof item === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item);
      case 'number':
        return typeof item === 'number' && Number.isFinite(item);
      case 'boolean':
        return typeof item === 'boolean';
      case 'date':
        return typeof item === 'string' && !Number.isNaN(Date.parse(item));
      case 'date?':
        return item === null || (typeof item === 'string' && !Number.isNaN(Date.parse(item)));
    }
  });
  return fits ? (items as CursorValue[]) : null;
}
