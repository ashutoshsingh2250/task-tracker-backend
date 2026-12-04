import { Injectable, Logger } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { unlockAccountIn } from '../auth/account-unlock.js';
import { AuthRepository } from '../auth/auth.repository.js';
import { SecurityNoticeDispatcher } from '../auth/notice/security-notice.js';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from './access.js';
import { AccessService } from './access.service.js';
import { NotFoundError, PermissionDeniedError } from './rbac.errors.js';
import type { Permission } from './permissions.js';
import { ScopeService } from './scope.service.js';

const ACCOUNT_ADMIN_PERMISSIONS: ReadonlySet<Permission> = new Set([
  'users:write',
  'roles:manage',
  'settings:write',
  'billing:manage',
  'audit:read',
]);

/** Account actions an administrator takes on another user (Section 8.10). */
@Injectable()
export class UserAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authRepo: AuthRepository,
    private readonly access: AccessService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    private readonly notices: SecurityNoticeDispatcher,
  ) {}

  private readonly logger = new Logger(UserAdminService.name);

  unlock(ctx: AuthContext, access: Access, userId: string, meta: RequestMeta): Promise<'unlocked' | 'not-locked'> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'users:write', userId);
      const result = await unlockAccountIn(
        tx,
        ctx.tenantId,
        userId,
        { actorType: 'USER', actorId: ctx.userId, source: 'admin' },
        meta,
        this.authRepo,
      );
      if (result === 'not-found') {
        throw new NotFoundError('User');
      }
      return result;
    });
  }

  /**
   * Turns MFA off, deletes recovery codes, and signs the user out everywhere, so they enroll again at the next
   * sign-in, then emails them a notice. Resetting MFA weakens an account, so the target must not hold an
   * account-administration permission the actor lacks (an HR Admin cannot reset a Tenant Admin).
   */
  async resetMfa(ctx: AuthContext, access: Access, userId: string, meta: RequestMeta): Promise<'reset' | 'not-enrolled'> {
    const outcome = await this.resetMfaIn(ctx, access, userId, meta);
    if (outcome.result === 'reset') {
      // After the commit, so a notice never announces a reset that rolled back. The reset stands if queueing fails.
      try {
        await this.notices.dispatch({ tenantId: ctx.tenantId, userId, kind: 'mfa_reset', occurredAt: outcome.at.toISOString() });
      } catch (error) {
        this.logger.error(`MFA reset notice for user ${userId} not queued: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return outcome.result;
  }

  /**
   * For actions that weaken or take over an account (MFA reset, a new sign-in email or phone, deactivation,
   * reactivation): the target must not hold an account-administration permission the actor lacks.
   */
  async assertNoAdminPermissionsBeyond(
    tx: TenantTransaction,
    ctx: AuthContext,
    access: Access,
    userId: string,
    action: string,
  ): Promise<void> {
    const target = await this.access.loadIn(tx, { userId, tenantId: ctx.tenantId });
    const beyondActor = target
      .permissions()
      .filter((permission) => ACCOUNT_ADMIN_PERMISSIONS.has(permission) && !access.has(permission));
    if (beyondActor.length > 0) {
      throw new PermissionDeniedError(`You cannot ${action} someone with permissions you do not hold.`);
    }
  }

  private resetMfaIn(ctx: AuthContext, access: Access, userId: string, meta: RequestMeta) {
    return this.prisma.withTenant(ctx.tenantId, async (tx): Promise<{ result: 'reset' | 'not-enrolled'; at: Date }> => {
      await this.scope.assertUser(tx, access, 'users:write', userId);
      await this.assertNoAdminPermissionsBeyond(tx, ctx, access, userId, 'reset MFA for');
      const user = await this.authRepo.findUserById(tx, userId);
      if (!user) {
        throw new NotFoundError('User');
      }
      const now = this.clock.now();
      if (!user.mfaEnabledAt && !user.mfaSecretEnc) {
        return { result: 'not-enrolled', at: now };
      }
      await this.authRepo.updateUser(tx, userId, { mfaSecretEnc: null, mfaEnabledAt: null, mfaLastUsedStep: null });
      const recoveryCodesDeleted = await this.authRepo.deleteRecoveryCodes(tx, userId);
      const sessionsRevoked = await this.authRepo.revokeSessions(tx, { userId }, now);
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'auth.mfa_reset',
        entityType: 'User',
        entityId: userId,
        before: { mfaEnabledAt: user.mfaEnabledAt?.toISOString() ?? null, enrollmentPending: !user.mfaEnabledAt },
        after: { mfaEnabledAt: null, recoveryCodesDeleted, sessionsRevoked },
        meta,
      });
      return { result: 'reset', at: now };
    });
  }
}
