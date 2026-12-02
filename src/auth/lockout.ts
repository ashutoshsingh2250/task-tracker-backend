import { z } from 'zod';

/** Consecutive failed password or MFA checks before the account locks. */
export const LOCKOUT_THRESHOLD = 10;

/** A lock ends by itself after this long, unless the tenant sets settings.lockout.autoUnlockMinutes. */
export const DEFAULT_AUTO_UNLOCK_MINUTES = 30;

/** 0 turns automatic unlock off, so only an admin unlock clears the lock. */
const autoUnlockSchema = z.number().int().min(0).max(24 * 60);

/** True when this failure is the one that locks the account. An account that is already locked stays as it is. */
export function reachesLockout(failedLoginCount: number, lockedAt: Date | null): boolean {
  return lockedAt === null && failedLoginCount >= LOCKOUT_THRESHOLD;
}

/** Reads settings.lockout.autoUnlockMinutes. A missing or invalid value falls back to the default. */
export function resolveAutoUnlockMinutes(settings: unknown): number {
  const raw = (settings as { lockout?: { autoUnlockMinutes?: unknown } } | null)?.lockout?.autoUnlockMinutes;
  const parsed = autoUnlockSchema.safeParse(raw);
  return parsed.success ? parsed.data : DEFAULT_AUTO_UNLOCK_MINUTES;
}

export function lockExpired(lockedAt: Date, now: Date, autoUnlockMinutes: number): boolean {
  return autoUnlockMinutes > 0 && lockedAt.getTime() + autoUnlockMinutes * 60_000 <= now.getTime();
}
