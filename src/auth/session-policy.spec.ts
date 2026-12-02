import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_POLICY, resolveSessionPolicy, sessionState } from './session-policy.js';

describe('resolveSessionPolicy', () => {
  it('uses the spec defaults: 30 minutes idle, 12 hours absolute, 5 sessions', () => {
    expect(resolveSessionPolicy({})).toEqual({ idleMinutes: 30, absoluteHours: 12, maxConcurrent: 5 });
    expect(resolveSessionPolicy(null)).toEqual(DEFAULT_SESSION_POLICY);
  });

  it('applies valid tenant overrides and ignores invalid ones', () => {
    expect(resolveSessionPolicy({ session: { idleMinutes: 15, absoluteHours: 0, maxConcurrent: 3 } })).toEqual({
      idleMinutes: 15,
      absoluteHours: 12,
      maxConcurrent: 3,
    });
    expect(resolveSessionPolicy({ session: { idleMinutes: '15' } })).toEqual(DEFAULT_SESSION_POLICY);
  });
});

describe('sessionState', () => {
  const policy = DEFAULT_SESSION_POLICY;
  const start = new Date('2026-12-02T09:00:00Z');
  const session = { revokedAt: null, lastSeenAt: start, expiresAt: new Date(start.getTime() + 12 * 3_600_000) };
  const at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);

  it('is active until the idle timeout', () => {
    expect(sessionState(session, policy, at(29))).toBe('active');
    expect(sessionState(session, policy, at(30))).toBe('idle');
  });

  it('expires at the absolute timeout even when recently active', () => {
    expect(sessionState({ ...session, lastSeenAt: at(12 * 60 - 1) }, policy, at(12 * 60))).toBe('expired');
  });

  it('reports a revoked session first', () => {
    expect(sessionState({ ...session, revokedAt: start }, policy, at(1))).toBe('revoked');
  });
});
