import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { assignRequestId, resolveRequestId } from './request-id.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('resolveRequestId', () => {
  it('keeps a safe client-supplied ID', () => {
    expect(resolveRequestId('req-123_abc.def')).toBe('req-123_abc.def');
  });

  it('generates a UUID when the header is missing', () => {
    expect(resolveRequestId(undefined)).toMatch(UUID);
  });

  it('replaces IDs with unsafe characters', () => {
    expect(resolveRequestId('abc\ninjected log line')).toMatch(UUID);
  });

  it('replaces IDs longer than 128 characters', () => {
    expect(resolveRequestId('a'.repeat(129))).toMatch(UUID);
  });

  it('replaces repeated headers', () => {
    expect(resolveRequestId(['one', 'two'])).toMatch(UUID);
  });
});

describe('assignRequestId', () => {
  function fakeExchange(incoming?: string) {
    const headers = new Map<string, string>();
    const req = { headers: { 'x-request-id': incoming } } as unknown as IncomingMessage;
    const res = {
      getHeader: (name: string) => headers.get(name),
      setHeader: (name: string, value: string) => headers.set(name, value),
    } as unknown as ServerResponse;
    return { req, res, headers };
  }

  it('sets the response header', () => {
    const { req, res, headers } = fakeExchange('client-id-1');
    expect(assignRequestId(req, res)).toBe('client-id-1');
    expect(headers.get('x-request-id')).toBe('client-id-1');
  });

  it('returns the same ID when called twice for one request', () => {
    const { req, res } = fakeExchange();
    expect(assignRequestId(req, res)).toBe(assignRequestId(req, res));
  });
});
