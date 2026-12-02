import { writeAudit } from '../audit/audit.repository.js';
import type { ActorType } from '../generated/prisma/client.js';
import type { PrismaService, TenantTransaction } from '../prisma/prisma.service.js';
import type { RequestMeta } from './auth-context.js';
import { AuthRepository } from './auth.repository.js';

export interface UnlockActor {
  actorType: ActorType;
  actorId?: string | null;
  /** Where the unlock came from, for the audit row (for example cli or admin-console). */
  source: string;
}

export type UnlockResult = 'unlocked' | 'not-locked' | 'not-found';

/** Clears the lock and the failure count. Shared by AuthService and the user:unlock CLI. */
export function unlockAccount(
  prisma: PrismaService,
  tenantId: string,
  userId: string,
  actor: UnlockActor,
  meta?: RequestMeta,
  repo = new AuthRepository(),
): Promise<UnlockResult> {
  return prisma.withTenant(tenantId, (tx) => unlockAccountIn(tx, tenantId, userId, actor, meta, repo));
}

/** The same, inside a caller's transaction (the admin endpoint checks scope in it first). */
export async function unlockAccountIn(
  tx: TenantTransaction,
  tenantId: string,
  userId: string,
  actor: UnlockActor,
  meta?: RequestMeta,
  repo = new AuthRepository(),
): Promise<UnlockResult> {
  const user = await repo.findUserById(tx, userId);
  if (!user) {
    return 'not-found';
  }
  if (!user.lockedAt) {
    return 'not-locked';
  }
  await repo.updateUser(tx, userId, { lockedAt: null, failedLoginCount: 0 });
  await writeAudit(tx, {
    tenantId,
    actorType: actor.actorType,
    actorId: actor.actorId,
    action: 'auth.account_unlocked',
    entityType: 'User',
    entityId: userId,
    before: { lockedAt: user.lockedAt.toISOString(), failedLoginCount: user.failedLoginCount },
    after: { lockedAt: null, failedLoginCount: 0, source: actor.source },
    meta,
  });
  return 'unlocked';
}
