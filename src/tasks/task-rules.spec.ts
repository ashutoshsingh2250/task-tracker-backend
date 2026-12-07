import { describe, expect, it } from 'vitest';
import {
  checkDescription,
  checkStatusName,
  checkTitle,
  completedAtAfter,
  containsPattern,
  datesInOrder,
  decodeListCursor,
  DESCRIPTION_MAX_LENGTH,
  encodeListCursor,
  fieldChanges,
  initialChanges,
  isOverdue,
  MIN_SORT_KEY_GAP,
  missingRequiredCategory,
  rebalancedKeys,
  SORT_KEY_STEP,
  sortKeyBetween,
  type TaskFields,
  TITLE_MAX_LENGTH,
} from './task-rules.js';

const NOW = new Date('2026-12-07T10:00:00Z');
const ID = '0b0e3f3c-9a43-4f7e-8f5d-6d2b3c4a5e6f';

function fields(overrides: Partial<TaskFields> = {}): TaskFields {
  return {
    title: 'Restock aisle 4',
    description: null,
    statusId: 'status-todo',
    priority: 'MEDIUM',
    assigneeId: null,
    parentId: null,
    startAt: null,
    dueAt: null,
    completedAt: null,
    recurrenceRule: null,
    recurrenceTimeZone: null,
    recurrenceSourceId: null,
    recurrenceDate: null,
    sortOrder: 1024,
    deletedAt: null,
    ...overrides,
  };
}

describe('checkTitle', () => {
  it('trims and accepts plain text', () => {
    expect(checkTitle('  Count stock  ')).toEqual({ value: 'Count stock' });
  });

  it('refuses an empty or blank title', () => {
    expect(checkTitle('')).toHaveProperty('problem');
    expect(checkTitle('   ')).toHaveProperty('problem');
  });

  it('counts code points, as Postgres does, so a character outside the BMP counts once', () => {
    expect(checkTitle('a'.repeat(TITLE_MAX_LENGTH))).toEqual({ value: 'a'.repeat(TITLE_MAX_LENGTH) });
    expect(checkTitle('𝒜'.repeat(TITLE_MAX_LENGTH))).toHaveProperty('value');
    expect(checkTitle('a'.repeat(TITLE_MAX_LENGTH + 1))).toHaveProperty('problem');
  });

  it('refuses line breaks and control characters', () => {
    expect(checkTitle('one\ntwo')).toHaveProperty('problem');
    expect(checkTitle('tab\there')).toHaveProperty('problem');
    expect(checkTitle(`bell${String.fromCharCode(7)}`)).toHaveProperty('problem');
    expect(checkTitle(`del${String.fromCharCode(127)}`)).toHaveProperty('problem');
  });

  it('keeps markup as plain text', () => {
    expect(checkTitle('<b>bold</b>')).toEqual({ value: '<b>bold</b>' });
  });
});

describe('checkDescription', () => {
  it('turns empty or blank into null', () => {
    expect(checkDescription(null)).toEqual({ value: null });
    expect(checkDescription('  \n ')).toEqual({ value: null });
  });

  it('keeps line breaks, tabs, and surrounding whitespace', () => {
    expect(checkDescription('  line one\n\tline two\r\n')).toEqual({ value: '  line one\n\tline two\r\n' });
  });

  it('refuses other control characters and too much text', () => {
    expect(checkDescription(`a${String.fromCharCode(0)}b`)).toHaveProperty('problem');
    expect(checkDescription('a'.repeat(DESCRIPTION_MAX_LENGTH))).toHaveProperty('value');
    expect(checkDescription('a'.repeat(DESCRIPTION_MAX_LENGTH + 1))).toHaveProperty('problem');
  });
});

describe('checkStatusName', () => {
  it('trims, and refuses blank, long, or multi-line names', () => {
    expect(checkStatusName(' Blocked ')).toEqual({ value: 'Blocked' });
    expect(checkStatusName(' ')).toHaveProperty('problem');
    expect(checkStatusName('a'.repeat(51))).toHaveProperty('problem');
    expect(checkStatusName('a\nb')).toHaveProperty('problem');
  });
});

describe('datesInOrder', () => {
  it('allows either date unset, equal dates, and due after start', () => {
    expect(datesInOrder(null, null)).toBe(true);
    expect(datesInOrder(NOW, null)).toBe(true);
    expect(datesInOrder(null, NOW)).toBe(true);
    expect(datesInOrder(NOW, NOW)).toBe(true);
    expect(datesInOrder(NOW, new Date(NOW.getTime() + 1))).toBe(true);
  });

  it('refuses due before start', () => {
    expect(datesInOrder(NOW, new Date(NOW.getTime() - 1))).toBe(false);
  });
});

describe('sortKeyBetween', () => {
  it('starts an empty column at STEP and appends STEP after the last key', () => {
    expect(sortKeyBetween(null, null)).toBe(SORT_KEY_STEP);
    expect(sortKeyBetween(3072, null)).toBe(3072 + SORT_KEY_STEP);
  });

  it('goes halfway to the first key at the top, and between neighbours otherwise', () => {
    expect(sortKeyBetween(null, 1024)).toBe(512);
    expect(sortKeyBetween(1024, 2048)).toBe(1536);
  });

  it('asks for a rebalance when the neighbours are too close', () => {
    expect(sortKeyBetween(1, 1 + MIN_SORT_KEY_GAP)).toBeNull();
    expect(sortKeyBetween(null, MIN_SORT_KEY_GAP)).toBeNull();
    expect(sortKeyBetween(5, 5)).toBeNull();
  });

  it('keeps strictly increasing keys when inserting at the same place over and over, then needs a rebalance', () => {
    let low = 1024;
    const high = 2048;
    let inserts = 0;
    for (;;) {
      const key = sortKeyBetween(low, high);
      if (key === null) {
        break;
      }
      expect(key).toBeGreaterThan(low);
      expect(key).toBeLessThan(high);
      low = key;
      inserts += 1;
    }
    expect(inserts).toBeGreaterThan(20);
    expect(high - low).toBeLessThan(2 * MIN_SORT_KEY_GAP);
  });

  it('keeps every key positive at the top', () => {
    let next = SORT_KEY_STEP;
    for (let index = 0; index < 100; index += 1) {
      const key = sortKeyBetween(null, next);
      if (key === null) {
        break;
      }
      expect(key).toBeGreaterThan(0);
      next = key;
    }
  });
});

describe('rebalancedKeys', () => {
  it('gives STEP-spaced keys from STEP', () => {
    expect(rebalancedKeys(0)).toEqual([]);
    expect(rebalancedKeys(3)).toEqual([SORT_KEY_STEP, 2 * SORT_KEY_STEP, 3 * SORT_KEY_STEP]);
  });
});

describe('completedAtAfter', () => {
  const earlier = new Date('2026-12-01T00:00:00Z');

  it('sets completedAt when entering DONE', () => {
    expect(completedAtAfter('IN_PROGRESS', 'DONE', null, NOW)).toEqual(NOW);
  });

  it('keeps completedAt when moving between DONE statuses', () => {
    expect(completedAtAfter('DONE', 'DONE', earlier, NOW)).toEqual(earlier);
    expect(completedAtAfter('DONE', 'DONE', null, NOW)).toEqual(NOW);
  });

  it('clears completedAt when leaving DONE, and keeps it unset elsewhere', () => {
    expect(completedAtAfter('DONE', 'TODO', earlier, NOW)).toBeNull();
    expect(completedAtAfter('TODO', 'REVIEW', null, NOW)).toBeNull();
  });
});

describe('isOverdue', () => {
  it('is due in the past and not DONE', () => {
    const past = new Date(NOW.getTime() - 1);
    expect(isOverdue(past, 'TODO', NOW)).toBe(true);
    expect(isOverdue(past, 'REVIEW', NOW)).toBe(true);
    expect(isOverdue(past, 'DONE', NOW)).toBe(false);
    expect(isOverdue(NOW, 'TODO', NOW)).toBe(false);
    expect(isOverdue(null, 'TODO', NOW)).toBe(false);
  });
});

describe('missingRequiredCategory', () => {
  it('needs a TODO and a DONE status', () => {
    expect(missingRequiredCategory([{ category: 'TODO' }, { category: 'DONE' }])).toBeNull();
    expect(missingRequiredCategory([{ category: 'IN_PROGRESS' }, { category: 'DONE' }])).toBe('TODO');
    expect(missingRequiredCategory([{ category: 'TODO' }, { category: 'REVIEW' }])).toBe('DONE');
    expect(missingRequiredCategory([])).toBe('TODO');
  });
});

describe('fieldChanges', () => {
  it('records old and new values for ids, enums, and dates', () => {
    const due = new Date('2026-12-09T12:30:00Z');
    expect(fieldChanges(fields(), fields({ statusId: 'status-done', priority: 'HIGH', assigneeId: ID, dueAt: due }))).toEqual([
      { field: 'statusId', from: 'status-todo', to: 'status-done' },
      { field: 'priority', from: 'MEDIUM', to: 'HIGH' },
      { field: 'assigneeId', from: null, to: ID },
      { field: 'dueAt', from: null, to: due.toISOString() },
    ]);
  });

  it('names text fields and the board key without their values', () => {
    const changes = fieldChanges(fields(), fields({ title: 'Secret plan', description: 'Private notes', sortOrder: 2048 }));
    expect(changes).toEqual([{ field: 'title' }, { field: 'description' }, { field: 'sortOrder' }]);
    expect(JSON.stringify(changes)).not.toContain('Secret');
    expect(JSON.stringify(changes)).not.toContain('Private');
  });

  it('sees equal dates as unchanged', () => {
    expect(fieldChanges(fields({ dueAt: new Date(NOW) }), fields({ dueAt: new Date(NOW) }))).toEqual([]);
  });
});

describe('initialChanges', () => {
  it('lists set values and names the text fields', () => {
    const changes = initialChanges(fields({ description: 'Bring the ladder', assigneeId: ID }));
    expect(changes).toEqual([
      { field: 'statusId', from: null, to: 'status-todo' },
      { field: 'priority', from: null, to: 'MEDIUM' },
      { field: 'assigneeId', from: null, to: ID },
      { field: 'title' },
      { field: 'description' },
    ]);
    expect(JSON.stringify(changes)).not.toContain('Restock');
    expect(JSON.stringify(changes)).not.toContain('ladder');
  });
});

describe('containsPattern', () => {
  it('escapes LIKE wildcards and the escape character', () => {
    expect(containsPattern('50%_off')).toBe('%50\\%\\_off%');
    expect(containsPattern('back\\slash')).toBe('%back\\\\slash%');
    expect(containsPattern('plain')).toBe('%plain%');
  });
});

describe('list cursors', () => {
  it('round-trip typed values', () => {
    const cursor = encodeListCursor(['dueAt', null, ID]);
    expect(decodeListCursor(cursor, ['string', 'date?', 'uuid'])).toEqual(['dueAt', null, ID]);
    expect(decodeListCursor(encodeListCursor([1536.5, ID]), ['number', 'uuid'])).toEqual([1536.5, ID]);
  });

  it('refuse garbage, wrong lengths, and wrong types', () => {
    expect(decodeListCursor('not base64 json', ['string'])).toBeNull();
    expect(decodeListCursor(encodeListCursor(['a']), ['string', 'uuid'])).toBeNull();
    expect(decodeListCursor(encodeListCursor(['createdAt', 'not a date', ID]), ['string', 'date', 'uuid'])).toBeNull();
    expect(decodeListCursor(encodeListCursor(['x', 'not-a-uuid']), ['string', 'uuid'])).toBeNull();
    expect(decodeListCursor(encodeListCursor([Number.MAX_VALUE * 10, ID]), ['number', 'uuid'])).toBeNull();
  });
});
