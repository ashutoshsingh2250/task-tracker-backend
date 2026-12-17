import { Injectable, Logger } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { RequestValidationError } from '../common/problems.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { AttemptLimiter } from '../rate-limit/attempt-limiter.js';
import { type UnlockActor, unlockAccount, type UnlockResult } from './account-unlock.js';
import type { AuthContext, RequestMeta } from './auth-context.js';
import { InvalidCredentialsError, InvalidOtpError, passwordPolicyError } from './auth.errors.js';
import { type AuthUser, AuthRepository } from './auth.repository.js';
import { recordFailedCheck } from './failed-attempts.js';
import { identifierKey, normalizeIdentifier, normalizeSlug } from './identifier.js';
import { lockExpired, resolveAutoUnlockMinutes } from './lockout.js';
import { hashesMatch, KeyedHasher } from './keyed-hash.js';
import { OtpDispatcher } from './otp/otp-delivery.js';
import { isOtpCode, OTP_MAX_ATTEMPTS, OTP_TTL_MINUTES, otpHashInput } from './otp/otp-code.js';
import { PasswordHasher } from './password-hasher.js';
import { checkPassword } from './password-policy.js';
import { SessionService } from './session.service.js';

export interface LoginInput {
  tenantSlug: string;
  identifier: string;
  password: string;
}

export interface LoginResult {
  token: string;
  expiresAt: Date;
  mfaRequired: boolean;
}

export interface PasswordResetConfirmInput {
  tenantSlug: string;
  identifier: string;
  code: string;
  newPassword: string;
}

type LoginFailure = 'unknown_account' | 'no_password' | 'wrong_password' | 'locked' | 'inactive';

/**
 * Users who can reset a password. A reset also activates an invited user (first login), until the invitation
 * expires. An administrator then resends it.
 */
function canResetPassword(user: AuthUser, now: Date): boolean {
  if (user.status === 'ACTIVE') {
    return true;
  }
  return user.status === 'INVITED' && (user.invitationExpiresAt === null || user.invitationExpiresAt > now);
}

interface ResolvedAccount {
  slug: string | null;
  tenantId: string | null;
  user: AuthUser | null;
  /** Rate-limit keys: the IP, and the account (or the identifier, when there is no account). */
  attemptKeys: string[];
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  hasAttendanceConsent(user: AuthContext): Promise<boolean> {
    return this.prisma.withTenant(user.tenantId, (tx) => this.repo.hasAttendanceConsent(tx, user.userId));
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuthRepository,
    private readonly sessions: SessionService,
    private readonly passwords: PasswordHasher,
    private readonly hasher: KeyedHasher,
    private readonly limiter: AttemptLimiter,
    private readonly otpDispatcher: OtpDispatcher,
    private readonly clock: Clock,
  ) {}

  /**
   * Every path does the same work: a slug lookup, an account lookup, one Argon2id verification, and one
   * transaction with an audit row (when the tenant exists). Every failure is the same InvalidCredentialsError.
   */
  async login(input: LoginInput, meta: RequestMeta): Promise<LoginResult> {
    const account = await this.resolveAccount(input.tenantSlug, input.identifier, meta);
    await this.limiter.consume('auth', account.attemptKeys);

    const { tenantId } = account;
    const user = tenantId && account.user ? await this.expireLock(tenantId, account.user, meta) : account.user;
    const passwordOk = await this.passwords.verify(user?.passwordHash, input.password);
    const failure = this.loginFailure(user, passwordOk);
    if (!tenantId) {
      throw new InvalidCredentialsError();
    }

    if (failure || !user) {
      await this.prisma.withTenant(tenantId, async (tx) => {
        if (user && failure === 'wrong_password') {
          await recordFailedCheck(tx, this.repo, { tenantId, userId: user.id, now: this.clock.now(), meta });
        }
        await writeAudit(tx, {
          tenantId,
          actorType: 'USER',
          actorId: user?.id,
          action: 'auth.login_failed',
          entityType: 'User',
          entityId: user?.id,
          after: { reason: failure ?? 'unknown_account' },
          meta,
        });
      });
      throw new InvalidCredentialsError();
    }

    const rehash = user.passwordHash && this.passwords.needsRehash(user.passwordHash);
    const mfaRequired = user.mfaEnabledAt !== null;
    const session = await this.prisma.withTenant(tenantId, async (tx) => {
      await this.repo.updateUser(tx, user.id, {
        failedLoginCount: 0,
        ...(rehash ? { passwordHash: await this.passwords.hash(input.password) } : {}),
      });
      const settings = await this.repo.tenantSettings(tx, tenantId);
      const created = await this.sessions.create(tx, {
        tenantId,
        userId: user.id,
        settings,
        mfaVerified: !mfaRequired,
        meta,
      });
      await writeAudit(tx, {
        tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.login_succeeded',
        entityType: 'Session',
        entityId: created.sessionId,
        after: { mfaRequired, sessionsRevoked: created.revokedSessionIds.length },
        meta,
      });
      return created;
    });
    await this.limiter.refund('auth', account.attemptKeys);
    return { token: session.token, expiresAt: session.expiresAt, mfaRequired };
  }

  async logout(user: AuthContext, meta: RequestMeta): Promise<void> {
    await this.prisma.withTenant(user.tenantId, async (tx) => {
      const revoked = await this.repo.revokeSessions(tx, { id: user.sessionId }, this.clock.now());
      if (revoked > 0) {
        await writeAudit(tx, {
          tenantId: user.tenantId,
          actorType: 'USER',
          actorId: user.userId,
          action: 'auth.logout',
          entityType: 'Session',
          entityId: user.sessionId,
          meta,
        });
      }
    });
  }

  /** Returns normally whether or not the account exists. The code goes out through the worker. */
  async requestPasswordReset(input: { tenantSlug: string; identifier: string }, meta: RequestMeta): Promise<void> {
    const account = await this.resolveAccount(input.tenantSlug, input.identifier, meta);
    await this.limiter.consume('otp-send', account.attemptKeys);

    const { tenantId, user } = account;
    const now = this.clock.now();
    if (!tenantId || !user || !canResetPassword(user, now)) {
      return;
    }
    const otp = await this.prisma.withTenant(tenantId, async (tx) => {
      await this.repo.supersedeOtps(tx, user.id, 'PASSWORD_RESET', now);
      const created = await this.repo.createOtp(tx, {
        tenantId,
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        channel: 'EMAIL',
        expiresAt: new Date(now.getTime() + OTP_TTL_MINUTES * 60_000),
      });
      await writeAudit(tx, {
        tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.password_reset_requested',
        entityType: 'OtpCode',
        entityId: created.id,
        after: { channel: 'EMAIL' },
        meta,
      });
      return created;
    });

    try {
      await this.otpDispatcher.dispatch({ tenantId, otpId: otp.id });
    } catch (error) {
      // The response must not differ for known accounts, so a queue failure is logged, not returned.
      this.logger.error(`Could not queue OTP ${otp.id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Sets a new password with a reset code and revokes every session of the user. */
  async confirmPasswordReset(input: PasswordResetConfirmInput, meta: RequestMeta): Promise<void> {
    const identifier = normalizeIdentifier(input.identifier);
    const earlyViolations = checkPassword(input.newPassword, identifier && 'email' in identifier ? identifier.email : null);
    if (earlyViolations.length > 0) {
      throw passwordPolicyError('newPassword', earlyViolations);
    }

    const account = await this.resolveAccount(input.tenantSlug, input.identifier, meta);
    await this.limiter.consume('auth', account.attemptKeys);
    const { tenantId, user } = account;
    const now = this.clock.now();
    if (!tenantId || !user || !canResetPassword(user, now) || !isOtpCode(input.code)) {
      throw new InvalidOtpError();
    }

    const outcome = await this.prisma.withTenant(tenantId, async (tx): Promise<'ok' | 'invalid' | RequestValidationError> => {
      // The row lock makes activation, and the active period it opens, happen once.
      const status = await this.repo.lockUserStatus(tx, user.id);
      if (status === null || status === 'DEACTIVATED') {
        return 'invalid';
      }
      const otp = await this.repo.findActiveOtp(tx, user.id, 'PASSWORD_RESET', now);
      if (!otp?.codeHash) {
        return 'invalid';
      }
      const expected = this.hasher.hash('otp', otpHashInput(user.id, 'PASSWORD_RESET', input.code));
      if (!hashesMatch(otp.codeHash, expected)) {
        const attempts = otp.attempts + 1;
        const exhausted = attempts >= OTP_MAX_ATTEMPTS;
        await this.repo.updateOtp(tx, otp.id, { attempts, consumedAt: exhausted ? now : null });
        await writeAudit(tx, {
          tenantId,
          actorType: 'USER',
          actorId: user.id,
          action: 'auth.otp_failed',
          entityType: 'OtpCode',
          entityId: otp.id,
          before: { attempts: otp.attempts },
          after: { attempts, exhausted },
          meta,
        });
        return 'invalid';
      }

      const violations = checkPassword(input.newPassword, user.email);
      if (violations.length > 0) {
        return passwordPolicyError('newPassword', violations);
      }
      const activated = status === 'INVITED';
      await this.repo.updateOtp(tx, otp.id, { consumedAt: now });
      await this.repo.updateUser(tx, user.id, {
        passwordHash: await this.passwords.hash(input.newPassword),
        failedLoginCount: 0,
        ...(activated ? { status: 'ACTIVE', invitationExpiresAt: null } : {}),
      });
      if (activated) {
        await this.repo.openActivePeriod(tx, tenantId, user.id, now);
      }
      const sessionsRevoked = await this.repo.revokeSessions(tx, { userId: user.id }, now);
      await writeAudit(tx, {
        tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.password_reset',
        entityType: 'User',
        entityId: user.id,
        before: activated ? { status: 'INVITED' } : undefined,
        after: { sessionsRevoked, ...(activated ? { status: 'ACTIVE' } : {}) },
        meta,
      });
      return 'ok';
    });

    if (outcome instanceof RequestValidationError) {
      throw outcome;
    }
    if (outcome === 'invalid') {
      throw new InvalidOtpError();
    }
    await this.limiter.refund('auth', account.attemptKeys);
  }

  async recordConsent(user: AuthContext, consentVersion: string, meta: RequestMeta): Promise<void> {
    await this.prisma.withTenant(user.tenantId, async (tx) => {
      const before = await this.repo.findUserById(tx, user.userId);
      const now = this.clock.now();
      await this.repo.updateUser(tx, user.userId, { consentVersion, consentAt: now });
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'user.consent_recorded',
        entityType: 'User',
        entityId: user.userId,
        before: { consentVersion: before?.consentVersion ?? null, consentAt: before?.consentAt?.toISOString() ?? null },
        after: { consentVersion, consentAt: now.toISOString() },
        meta,
      });
    });
  }

  /** For the user:unlock CLI now, and the admin endpoint with RBAC (deliverable 5). */
  unlockAccount(tenantId: string, userId: string, actor: UnlockActor, meta?: RequestMeta): Promise<UnlockResult> {
    return unlockAccount(this.prisma, tenantId, userId, actor, meta, this.repo);
  }

  /** Clears a lock older than the tenant's automatic unlock time, so this attempt is judged like any other. */
  private async expireLock(tenantId: string, user: AuthUser, meta: RequestMeta): Promise<AuthUser> {
    if (!user.lockedAt) {
      return user;
    }
    const settings = await this.prisma.withTenant(tenantId, (tx) => this.repo.tenantSettings(tx, tenantId));
    if (!lockExpired(user.lockedAt, this.clock.now(), resolveAutoUnlockMinutes(settings))) {
      return user;
    }
    const result = await unlockAccount(this.prisma, tenantId, user.id, { actorType: 'SYSTEM', source: 'auto-unlock' }, meta, this.repo);
    return result === 'unlocked' ? { ...user, lockedAt: null, failedLoginCount: 0 } : user;
  }

  private loginFailure(user: AuthUser | null, passwordOk: boolean): LoginFailure | null {
    if (!user) {
      return 'unknown_account';
    }
    if (!user.passwordHash) {
      return 'no_password';
    }
    if (!passwordOk) {
      return 'wrong_password';
    }
    if (user.lockedAt) {
      return 'locked';
    }
    return user.status === 'ACTIVE' ? null : 'inactive';
  }

  private async resolveAccount(rawSlug: string, rawIdentifier: string, meta: RequestMeta): Promise<ResolvedAccount> {
    const slug = normalizeSlug(rawSlug);
    const identifier = normalizeIdentifier(rawIdentifier);
    const tenantId = slug ? await this.prisma.tenantIdForSlug(slug) : null;
    const user =
      tenantId && identifier ? await this.prisma.withTenant(tenantId, (tx) => this.repo.findUserByIdentifier(tx, identifier)) : null;
    const accountKey =
      tenantId && user ? `user:${tenantId}:${user.id}` : `unknown:${slug ?? rawSlug.trim().toLowerCase()}:${identifierKey(identifier, rawIdentifier)}`;
    return { slug, tenantId, user, attemptKeys: [`ip:${meta.ip ?? 'unknown'}`, `account:${accountKey}`] };
  }
}
