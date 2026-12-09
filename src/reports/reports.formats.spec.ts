import { describe, expect, it } from 'vitest';
import { reportParamErrors } from './reports.catalog.js';
import { buildReport } from './reports.formats.js';

describe('report catalog', () => {
  it('rejects unknown parameters and windows over one year', () => {
    expect(reportParamErrors('late-early', { siteId: '00000000-0000-4000-8000-000000000001' })).toEqual([
      { field: 'params.siteId', messages: ['Not a parameter of the late-early report.'] },
    ]);
    expect(reportParamErrors('late-early', { from: '2025-01-01', to: '2026-01-02' })).toEqual([
      { field: 'params.to', messages: ['The window can cover at most 366 days.'] },
    ]);
  });
});

describe('buildReport', () => {
  it('quotes CSV cells according to RFC 4180', async () => {
    const report = await buildReport({
      type: 'overdue-tasks',
      title: 'Overdue tasks',
      context: '2026-12-09',
      headers: ['Task', 'Owner'],
      rows: [['Fix, now', 'A "person"']],
    }, 'csv');

    expect(report.extension).toBe('csv');
    expect(report.contentType).toBe('text/csv; charset=utf-8');
    expect(report.bytes.toString('utf8')).toBe('Task,Owner\r\n"Fix, now","A ""person"""\r\n');
  });
});
