import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { keyedHash } from './keyed-hash.js';
import { createSessionToken, parseSessionToken } from './session-token.js';

describe('session tokens', () => {
  const tenantId = randomUUID();

  it('has the format <tenantId>.<32 random bytes in base64url>', () => {
    const token = createSessionToken(tenantId);
    const [prefix, random] = token.split('.');
    expect(prefix).toBe(tenantId);
    expect(Buffer.from(random, 'base64url')).toHaveLength(32);
    expect(random).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it('is different every time', () => {
    expect(createSessionToken(tenantId)).not.toBe(createSessionToken(tenantId));
  });

  it('parses the tenant id from a well-formed token', () => {
    expect(parseSessionToken(createSessionToken(tenantId))).toEqual({ tenantId });
  });

  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['no separator', `${tenantId}${'a'.repeat(43)}`],
    ['not a UUID', `not-a-tenant.${'a'.repeat(43)}`],
    ['uppercase UUID', `${tenantId.toUpperCase()}.${'a'.repeat(43)}`],
    ['short random part', `${tenantId}.${'a'.repeat(42)}`],
    ['long random part', `${tenantId}.${'a'.repeat(44)}`],
    ['padding', `${tenantId}.${'a'.repeat(42)}=`],
    ['extra segment', `${tenantId}.${'a'.repeat(43)}.x`],
    ['whitespace', ` ${tenantId}.${'a'.repeat(43)}`],
  ])('rejects a token with %s', (_label, token) => {
    expect(parseSessionToken(token)).toBeNull();
  });

  it('hashes the whole token, so editing the tenant prefix changes the hash', () => {
    const secret = Buffer.alloc(32, 7);
    const token = createSessionToken(tenantId);
    const forged = `${randomUUID()}.${token.split('.')[1]}`;
    expect(parseSessionToken(forged)).not.toBeNull();
    expect(keyedHash(secret, 'session', forged)).not.toBe(keyedHash(secret, 'session', token));
  });
});
