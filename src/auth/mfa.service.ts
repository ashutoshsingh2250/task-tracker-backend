import { Inject, Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { SECRETS } from '../config/config.module.js';
import type { Secrets } from '../config/secrets.js';
import { RequestValidationError } from '../common/problems.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { AttemptLimiter } from '../rate-limit/attempt-limiter.js';
import type { AuthContext, RequestMeta } from './auth-context.js';
import { InvalidMfaCodeError, MfaStateError } from './auth.errors.js';
import { type AuthUser, AuthRepository } from './auth.repository.js';
import { recordFailedCheck } from './failed-attempts.js';
import { KeyedHasher } from './keyed-hash.js';
import { generateRecoveryCodes, normalizeRecoveryCode } from './recovery-codes.js';
import { decryptSecret, encryptSecret } from './secret-box.js';
import { createTotpSecret, totpUri, verifyTotp } from './totp.js';

export interface MfaEnrollment {
  secret: string;
  otpauthUri: string;
}

export interface MfaVerifyInput {
  code?: string;
  recoveryCode?: string;
}

type CheckOutcome<T> = { ok: true; value: T } | { ok: false; error: Error };

@Injectable()
export class MfaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuthRepository,
    private readonly hasher: KeyedHasher,
    private readonly limiter: AttemptLimiter,
    private readonly clock: Clock,
    @Inject(SECRETS) private readonly secrets: Secrets,
  ) {}

  /** Starts (or restarts) enrollment. The secret is stored encrypted and is not active until confirmed. */
  enroll(ctx: AuthContext, meta: RequestMeta): Promise<MfaEnrollment> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const user = await this.requireUser(tx, ctx);
      if (user.mfaEnabledAt) {
        throw new MfaStateError('MFA is already on for this account.');
      }
      const secret = createTotpSecret();
      await this.repo.updateUser(tx, user.id, {
        mfaSecretEnc: encryptSecret(this.secrets.mfaEncryptionKey, secret, this.aad(user)),
        mfaLastUsedStep: null,
      });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.mfa_enrollment_started',
        entityType: 'User',
        entityId: user.id,
        meta,
      });
      return { secret, otpauthUri: totpUri(secret, user.email) };
    });
  }

  /** Turns MFA on with a first valid code, marks this session verified, and returns new recovery codes once. */
  async confirm(ctx: AuthContext, code: string, meta: RequestMeta): Promise<string[]> {
    const keys = this.attemptKeys(ctx, meta);
    await this.limiter.consume('auth', keys);
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx): Promise<CheckOutcome<string[]>> => {
      const user = await this.requireUser(tx, ctx);
      if (user.mfaEnabledAt || !user.mfaSecretEnc) {
        return { ok: false, error: new MfaStateError('Start MFA enrollment first.') };
      }
      const now = this.clock.now();
      const step = verifyTotp(this.decrypt(user), code, now, user.mfaLastUsedStep);
      if (step === null) {
        await this.recordFailure(tx, ctx, now, 'totp', meta);
        return { ok: false, error: new InvalidMfaCodeError() };
      }
      const recoveryCodes = generateRecoveryCodes();
      await this.repo.replaceRecoveryCodes(tx, ctx.tenantId, user.id, recoveryCodes.map((c) => this.hashRecoveryCode(c)));
      await this.repo.updateUser(tx, user.id, { mfaEnabledAt: now, mfaLastUsedStep: step, failedLoginCount: 0 });
      await this.repo.updateSession(tx, ctx.sessionId, { mfaVerifiedAt: now });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.mfa_enabled',
        entityType: 'User',
        entityId: user.id,
        before: { mfaEnabledAt: null },
        after: { mfaEnabledAt: now.toISOString(), recoveryCodes: recoveryCodes.length },
        meta,
      });
      return { ok: true, value: recoveryCodes };
    });
    if (!outcome.ok) {
      throw outcome.error;
    }
    await this.limiter.refund('auth', keys);
    return outcome.value;
  }

  /** Completes sign-in for a session created before MFA verification. Accepts a TOTP code or a recovery code. */
  async verify(ctx: AuthContext, input: MfaVerifyInput, meta: RequestMeta): Promise<void> {
    if (Boolean(input.code) === Boolean(input.recoveryCode)) {
      throw new RequestValidationError([{ field: 'code', messages: ['Send either code or recoveryCode.'] }]);
    }
    const keys = this.attemptKeys(ctx, meta);
    await this.limiter.consume('auth', keys);
    const outcome = await this.prisma.withTenant(ctx.tenantId, async (tx): Promise<CheckOutcome<null>> => {
      const user = await this.requireUser(tx, ctx);
      if (!user.mfaEnabledAt || !user.mfaSecretEnc) {
        return { ok: false, error: new MfaStateError('MFA is not on for this account.') };
      }
      const now = this.clock.now();
      const method = input.code ? 'totp' : 'recovery_code';
      let recoveryCodesLeft: number | undefined;
      if (input.code) {
        const step = verifyTotp(this.decrypt(user), input.code, now, user.mfaLastUsedStep);
        if (step === null) {
          await this.recordFailure(tx, ctx, now, method, meta);
          return { ok: false, error: new InvalidMfaCodeError() };
        }
        await this.repo.updateUser(tx, user.id, { mfaLastUsedStep: step, failedLoginCount: 0 });
      } else {
        const normalized = normalizeRecoveryCode(input.recoveryCode ?? '');
        const stored = normalized ? await this.repo.findUnusedRecoveryCode(tx, user.id, this.hasher.hash('recovery-code', normalized)) : null;
        if (!stored || !(await this.repo.useRecoveryCode(tx, stored.id, now))) {
          await this.recordFailure(tx, ctx, now, method, meta);
          return { ok: false, error: new InvalidMfaCodeError() };
        }
        await this.repo.updateUser(tx, user.id, { failedLoginCount: 0 });
        recoveryCodesLeft = await this.repo.countUnusedRecoveryCodes(tx, user.id);
      }
      await this.repo.updateSession(tx, ctx.sessionId, { mfaVerifiedAt: now });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: user.id,
        action: 'auth.mfa_verified',
        entityType: 'Session',
        entityId: ctx.sessionId,
        after: { method, ...(recoveryCodesLeft === undefined ? {} : { recoveryCodesLeft }) },
        meta,
      });
      return { ok: true, value: null };
    });
    if (!outcome.ok) {
      throw outcome.error;
    }
    await this.limiter.refund('auth', keys);
  }

  private async recordFailure(tx: TenantTransaction, ctx: AuthContext, now: Date, method: string, meta: RequestMeta) {
    const { locked } = await recordFailedCheck(tx, this.repo, { tenantId: ctx.tenantId, userId: ctx.userId, now, meta });
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: 'USER',
      actorId: ctx.userId,
      action: 'auth.mfa_failed',
      entityType: 'Session',
      entityId: ctx.sessionId,
      after: { method, locked },
      meta,
    });
  }

  private async requireUser(tx: TenantTransaction, ctx: AuthContext): Promise<AuthUser> {
    const user = await this.repo.findUserById(tx, ctx.userId);
    if (!user) {
      throw new Error('Authenticated user not found');
    }
    return user;
  }

  private decrypt(user: AuthUser): string {
    return decryptSecret(this.secrets.mfaEncryptionKey, user.mfaSecretEnc!, this.aad(user));
  }

  private aad(user: Pick<AuthUser, 'tenantId' | 'id'>): string {
    return `${user.tenantId}:${user.id}`;
  }

  private hashRecoveryCode(code: string): string {
    return this.hasher.hash('recovery-code', normalizeRecoveryCode(code)!);
  }

  private attemptKeys(ctx: AuthContext, meta: RequestMeta): string[] {
    return [`ip:${meta.ip ?? 'unknown'}`, `account:user:${ctx.tenantId}:${ctx.userId}`];
  }
}
