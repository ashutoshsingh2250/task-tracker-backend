import { describe, expect, it } from 'vitest';
import { auditView } from './audit-view.js';
import { cleanFilters, decodeAuditCursor, encodeAuditCursor, validateFilters } from './audit.service.js';
import { buildAuditCsv } from './audit-export.processor.js';

const row = {
  id: 9007199254740993n,
  actorId: 'actor',
  actorType: 'USER' as const,
  action: 'task.updated',
  entityType: 'Task',
  entityId: 'task-1',
  before: { title: 'old' },
  after: { title: 'new' },
  ip: '127.0.0.1',
  userAgent: 'test-agent',
  requestId: 'request-1',
  createdAt: new Date('2026-12-09T12:00:00.000Z'),
};

describe('audit serialization and filters', () => {
  it('round-trips BigInt cursor ids without precision loss', () => {
    const cursor = encodeAuditCursor(row);
    expect(decodeAuditCursor(cursor)).toEqual({ createdAt: row.createdAt, id: row.id });
  });

  it('rejects malformed cursor values', () => {
    expect(() => decodeAuditCursor('not-a-cursor')).toThrow();
    expect(() => decodeAuditCursor(Buffer.from('["2026-12-09", "-1"]').toString('base64url'))).toThrow();
  });

  it('serializes ids as strings and dates as ISO strings', () => {
    expect(auditView(row)).toMatchObject({ id: '9007199254740993', createdAt: '2026-12-09T12:00:00.000Z' });
    expect(() => JSON.stringify(auditView(row))).not.toThrow();
  });

  it('normalizes only string filter fields for persistence', () => {
    expect(cleanFilters({ action: 'task.updated', actorType: 'USER', from: undefined })).toEqual({ action: 'task.updated', actorType: 'USER' });
  });

  it('rejects inverted or overly broad date ranges', () => {
    expect(() => validateFilters({ from: '2026-12-10', to: '2026-12-09' })).toThrow();
    expect(() => validateFilters({ from: '2025-01-01', to: '2026-12-31' })).toThrow();
    expect(() => validateFilters({ from: '2026-12-01', to: '2026-12-31' })).not.toThrow();
  });
});

describe('audit CSV', () => {
  it('quotes RFC 4180 delimiters and neutralizes spreadsheet formulas', () => {
    const bytes = buildAuditCsv([{ ...auditView(row), action: '=1+1', entityId: 'comma,quote"and\nnewline' }]);
    const csv = bytes.toString('utf8');
    expect(csv).toContain("'=1+1");
    expect(csv).toContain('"comma,quote""and\nnewline"');
    expect(csv.endsWith('\r\n')).toBe(true);
  });

  it('emits safe empty cells for nullable metadata', () => {
    const bytes = buildAuditCsv([{ ...auditView(row), ip: null, userAgent: null, requestId: null }]);
    expect(bytes.toString('utf8')).toContain(',,');
  });
});
