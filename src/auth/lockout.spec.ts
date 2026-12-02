import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { AuthRepository, AuthUser } from './auth.repository.js';
import { recordFailedCheck } from './failed-attempts.js';
import { DEFAULT_AUTO_UNLOCK_MINUTES, lockExpired, LOCKOUT_THRESHOLD, reachesLockout, resolveAutoUnlockMinutes } from './lockout.js';

describe('reachesLockout', () => {
  it('locks on the failure that reaches the threshold', () => {
    expect(reachesLockout(LOCKOUT_THRESHOLD - 1, null)).toBe(false);
    expect(reachesLockout(LOCKOUT_THRESHOLD, null)).toBe(true);
    expect(reachesLockout(LOCKOUT_THRESHOLD + 3, null)).toBe(true);
  });

  it('does not lock an account that is already locked again', () => {
    expect(reachesLockout(LOCKOUT_THRESHOLD + 1, new Date())).toBe(false);
  });
});

describe('automatic unlock', () => {
  const lockedAt = new Date('2026-12-02T10:00:00Z');
  const after = (minutes: number) => new Date(lockedAt.getTime() + minutes * 60_000);

  it('defaults to 30 minutes', () => {
    expect(DEFAULT_AUTO_UNLOCK_MINUTES).toBe(30);
    expect(resolveAutoUnlockMinutes({})).toBe(30);
    expect(resolveAutoUnlockMinutes(null)).toBe(30);
  });

  it('reads a valid tenant override and ignores an invalid one', () => {
    expect(resolveAutoUnlockMinutes({ lockout: { autoUnlockMinutes: 60 } })).toBe(60);
    expect(resolveAutoUnlockMinutes({ lockout: { autoUnlockMinutes: 0 } })).toBe(0);
    for (const value of [-1, 1.5, '45', 24 * 60 + 1, null]) {
      expect(resolveAutoUnlockMinutes({ lockout: { autoUnlockMinutes: value } })).toBe(30);
    }
  });

  it('expires the lock exactly at the configured age', () => {
    expect(lockExpired(lockedAt, after(29.99), 30)).toBe(false);
    expect(lockExpired(lockedAt, after(30), 30)).toBe(true);
    expect(lockExpired(lockedAt, after(31), 30)).toBe(true);
  });

  it('never expires when automatic unlock is off', () => {
    expect(lockExpired(lockedAt, after(365 * 24 * 60), 0)).toBe(false);
  });
});

describe('recordFailedCheck', () => {
  const tenantId = randomUUID();
  const userId = randomUUID();
  const now = new Date('2026-12-02T10:00:00Z');
  const meta = { ip: '198.18.0.1', requestId: 'req-1' };

  function setup(countAfterIncrement: number, lockedAt: Date | null = null) {
    const repo = {
      incrementFailedLogins: vi.fn(() => Promise.resolve({ failedLoginCount: countAfterIncrement, lockedAt } as AuthUser)),
      updateUser: vi.fn(() => Promise.resolve({} as AuthUser)),
      revokeSessions: vi.fn(() => Promise.resolve(2)),
    };
    const audit = vi.fn<(args: { data: Record<string, unknown> }) => Promise<object>>(() => Promise.resolve({}));
    const tx = { auditLog: { create: audit } } as unknown as TenantTransaction;
    return { repo, audit, tx, run: () => recordFailedCheck(tx, repo as unknown as AuthRepository, { tenantId, userId, now, meta }) };
  }

  it('only counts a failure below the threshold', async () => {
    const { repo, audit, run } = setup(LOCKOUT_THRESHOLD - 1);
    await expect(run()).resolves.toEqual({ locked: false });
    expect(repo.incrementFailedLogins).toHaveBeenCalledWith(expect.anything(), userId);
    expect(repo.updateUser).not.toHaveBeenCalled();
    expect(repo.revokeSessions).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('locks, revokes sessions, and audits at the threshold', async () => {
    const { repo, audit, run } = setup(LOCKOUT_THRESHOLD);
    await expect(run()).resolves.toEqual({ locked: true });
    expect(repo.updateUser).toHaveBeenCalledWith(expect.anything(), userId, { lockedAt: now });
    expect(repo.revokeSessions).toHaveBeenCalledWith(expect.anything(), { userId }, now);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit.mock.calls[0][0].data).toMatchObject({
      tenantId,
      action: 'auth.lockout',
      entityId: userId,
      after: { lockedAt: now.toISOString(), failedLoginCount: LOCKOUT_THRESHOLD, sessionsRevoked: 2 },
      ip: meta.ip,
      requestId: meta.requestId,
    });
  });

  it('leaves an already locked account as it is', async () => {
    const { repo, run } = setup(LOCKOUT_THRESHOLD + 1, new Date('2026-12-01T00:00:00Z'));
    await expect(run()).resolves.toEqual({ locked: false });
    expect(repo.updateUser).not.toHaveBeenCalled();
  });
});
