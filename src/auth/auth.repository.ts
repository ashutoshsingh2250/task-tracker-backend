import { Injectable } from '@nestjs/common';
import type { OtpChannel, OtpPurpose, Prisma, UserStatus } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import type { LoginIdentifier } from './identifier.js';

const AUTH_USER_SELECT = {
  id: true,
  tenantId: true,
  email: true,
  phone: true,
  locale: true,
  status: true,
  passwordHash: true,
  failedLoginCount: true,
  lockedAt: true,
  mfaSecretEnc: true,
  mfaEnabledAt: true,
  mfaLastUsedStep: true,
  consentVersion: true,
  consentAt: true,
  invitationExpiresAt: true,
} satisfies Prisma.UserSelect;

export type AuthUser = Prisma.UserGetPayload<{ select: typeof AUTH_USER_SELECT }>;

/** Prisma access for the auth module. Every method runs inside a withTenant transaction. */
@Injectable()
export class AuthRepository {
  findUserByIdentifier(tx: TenantTransaction, identifier: LoginIdentifier): Promise<AuthUser | null> {
    return tx.user.findFirst({ where: identifier, select: AUTH_USER_SELECT });
  }

  findUserById(tx: TenantTransaction, userId: string): Promise<AuthUser | null> {
    return tx.user.findUnique({ where: { id: userId }, select: AUTH_USER_SELECT });
  }

  async hasAttendanceConsent(tx: TenantTransaction, userId: string): Promise<boolean> {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { consentAt: true } });
    return Boolean(user?.consentAt);
  }

  updateUser(tx: TenantTransaction, userId: string, data: Prisma.UserUpdateInput): Promise<AuthUser> {
    return tx.user.update({ where: { id: userId }, data, select: AUTH_USER_SELECT });
  }

  /** Locks the user's row for the rest of the transaction and returns its status, so status changes run one at a time. */
  async lockUserStatus(tx: TenantTransaction, userId: string): Promise<UserStatus | null> {
    const [row] = await tx.$queryRaw<{ status: UserStatus }[]>`SELECT status FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    return row?.status ?? null;
  }

  /** Opens an active period; call under the user row lock. At most one can be open (user_active_periods_one_open_key). */
  async openActivePeriod(tx: TenantTransaction, tenantId: string, userId: string, at: Date): Promise<void> {
    await tx.userActivePeriod.create({ data: { tenantId, userId, startedAt: at } });
  }

  /**
   * Closes the user's open period, if there is one; call under the user row lock. It ends at `at`, or 1 ms
   * after it started when `at` is not later (two instances' clocks can disagree; so short a period covers
   * no date).
   */
  closeActivePeriod(tx: TenantTransaction, userId: string, at: Date): Promise<number> {
    return tx.$executeRaw`
      UPDATE user_active_periods SET "endedAt" = GREATEST(${at}::timestamptz, "startedAt" + interval '1 millisecond')
      WHERE "userId" = ${userId}::uuid AND "endedAt" IS NULL`;
  }

  /** Atomic, so concurrent failures all count. */
  incrementFailedLogins(tx: TenantTransaction, userId: string): Promise<AuthUser> {
    return this.updateUser(tx, userId, { failedLoginCount: { increment: 1 } });
  }

  async tenantSettings(tx: TenantTransaction, tenantId: string): Promise<Prisma.JsonValue> {
    const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
    return tenant?.settings ?? null;
  }

  createSession(tx: TenantTransaction, data: Prisma.SessionUncheckedCreateInput) {
    return tx.session.create({ data, select: { id: true, expiresAt: true } });
  }

  findSessionByTokenHash(tx: TenantTransaction, tokenHash: string) {
    return tx.session.findUnique({
      where: { tokenHash },
      select: {
        id: true,
        tenantId: true,
        userId: true,
        mfaVerifiedAt: true,
        lastSeenAt: true,
        expiresAt: true,
        revokedAt: true,
        user: { select: { status: true, lockedAt: true, mfaEnabledAt: true } },
        tenant: { select: { status: true, settings: true } },
      },
    });
  }

  /** Sessions that are neither revoked nor past their absolute expiry, newest first. */
  activeSessionIds(tx: TenantTransaction, userId: string, now: Date) {
    return tx.session.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    });
  }

  async revokeSessions(tx: TenantTransaction, where: Prisma.SessionWhereInput, now: Date): Promise<number> {
    const result = await tx.session.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now } });
    return result.count;
  }

  updateSession(tx: TenantTransaction, sessionId: string, data: Prisma.SessionUpdateInput) {
    return tx.session.update({ where: { id: sessionId }, data, select: { id: true } });
  }

  async supersedeOtps(tx: TenantTransaction, userId: string, purpose: OtpPurpose, now: Date): Promise<void> {
    await tx.otpCode.updateMany({ where: { userId, purpose, consumedAt: null }, data: { consumedAt: now } });
  }

  createOtp(
    tx: TenantTransaction,
    data: { tenantId: string; userId: string; purpose: OtpPurpose; channel: OtpChannel; expiresAt: Date },
  ) {
    return tx.otpCode.create({ data, select: { id: true } });
  }

  /** The newest code that is still usable. Older codes are superseded when a new one is requested. */
  findActiveOtp(tx: TenantTransaction, userId: string, purpose: OtpPurpose, now: Date) {
    return tx.otpCode.findFirst({
      where: { userId, purpose, consumedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, codeHash: true, attempts: true },
    });
  }

  findOtpForDelivery(tx: TenantTransaction, otpId: string) {
    return tx.otpCode.findUnique({
      where: { id: otpId },
      select: {
        id: true,
        userId: true,
        purpose: true,
        channel: true,
        expiresAt: true,
        consumedAt: true,
        user: { select: { email: true, phone: true, locale: true } },
      },
    });
  }

  updateOtp(tx: TenantTransaction, otpId: string, data: Prisma.OtpCodeUpdateInput) {
    return tx.otpCode.update({ where: { id: otpId }, data, select: { id: true } });
  }

  async replaceRecoveryCodes(tx: TenantTransaction, tenantId: string, userId: string, codeHashes: string[]) {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    await tx.mfaRecoveryCode.createMany({ data: codeHashes.map((codeHash) => ({ tenantId, userId, codeHash })) });
  }

  async deleteRecoveryCodes(tx: TenantTransaction, userId: string): Promise<number> {
    const result = await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
    return result.count;
  }

  findUnusedRecoveryCode(tx: TenantTransaction, userId: string, codeHash: string) {
    return tx.mfaRecoveryCode.findFirst({ where: { userId, codeHash, usedAt: null }, select: { id: true } });
  }

  /** Conditional, so two requests racing with the same code cannot both use it. */
  async useRecoveryCode(tx: TenantTransaction, codeId: string, now: Date): Promise<boolean> {
    const result = await tx.mfaRecoveryCode.updateMany({ where: { id: codeId, usedAt: null }, data: { usedAt: now } });
    return result.count === 1;
  }

  countUnusedRecoveryCodes(tx: TenantTransaction, userId: string): Promise<number> {
    return tx.mfaRecoveryCode.count({ where: { userId, usedAt: null } });
  }
}
