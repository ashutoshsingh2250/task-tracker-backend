import { writeAudit } from '../audit/audit.repository.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { RequestMeta } from './auth-context.js';
import type { AuthRepository } from './auth.repository.js';
import { LOCKOUT_THRESHOLD, reachesLockout } from './lockout.js';

/**
 * Counts a failed password or MFA check for a known user and locks the account when the count reaches the
 * threshold. Revokes the user's sessions on lock. Writes the audit rows in the caller's transaction.
 */
export async function recordFailedCheck(
  tx: TenantTransaction,
  repo: AuthRepository,
  input: { tenantId: string; userId: string; now: Date; meta: RequestMeta },
): Promise<{ locked: boolean }> {
  const user = await repo.incrementFailedLogins(tx, input.userId);
  if (!reachesLockout(user.failedLoginCount, user.lockedAt)) {
    return { locked: false };
  }
  await repo.updateUser(tx, input.userId, { lockedAt: input.now });
  const sessionsRevoked = await repo.revokeSessions(tx, { userId: input.userId }, input.now);
  await writeAudit(tx, {
    tenantId: input.tenantId,
    actorType: 'SYSTEM',
    action: 'auth.lockout',
    entityType: 'User',
    entityId: input.userId,
    before: { lockedAt: null },
    after: { lockedAt: input.now.toISOString(), failedLoginCount: user.failedLoginCount, threshold: LOCKOUT_THRESHOLD, sessionsRevoked },
    meta: input.meta,
  });
  return { locked: true };
}
