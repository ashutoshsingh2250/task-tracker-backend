import { generateSync } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RECOVERY_CODE_COUNT } from '../../src/auth/recovery-codes.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { apiGet, apiPost, bodyOf, createTestApp, sessionCookieFrom, type TestApp } from '../support/test-app.js';

describe('TOTP MFA', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  const totp = (secret: string) => generateSync({ secret, epoch: Math.floor(t.clock.now().getTime() / 1000) });

  async function login(email: string) {
    const response = await apiPost(t.server, '/auth/login')
      .send({ tenantSlug: tenant.slug, identifier: email, password: TEST_PASSWORD })
      .expect(200);
    return { mfaRequired: bodyOf<{ mfaRequired: boolean }>(response).mfaRequired, cookie: sessionCookieFrom(response).header };
  }

  /** A user with MFA on. Returns the secret and recovery codes as the user saw them. */
  async function enrolledUser() {
    const user = await seedUser(owner, tenant.id);
    const { cookie } = await login(user.email);
    const enrollment = await apiPost(t.server, '/auth/mfa/enroll').set('Cookie', cookie).expect(200);
    const { secret } = bodyOf<{ secret: string }>(enrollment);
    const confirmed = await apiPost(t.server, '/auth/mfa/confirm').set('Cookie', cookie).send({ code: totp(secret) }).expect(200);
    // The next code must come from a later time step than the one used to confirm.
    t.clock.advance(30_000);
    return { user, secret, cookie, recoveryCodes: bodyOf<{ recoveryCodes: string[] }>(confirmed).recoveryCodes };
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('enrolls with an encrypted secret and confirms with a first code', async () => {
    const user = await seedUser(owner, tenant.id);
    const { cookie } = await login(user.email);
    const meBeforeEnrollment = await apiGet(t.server, '/auth/me').set('Cookie', cookie).expect(200);
    expect(bodyOf<{ mfaEnabled: boolean }>(meBeforeEnrollment).mfaEnabled).toBe(false);
    const enrollment = await apiPost(t.server, '/auth/mfa/enroll').set('Cookie', cookie).expect(200);
    expect(enrollment.headers['cache-control']).toBe('no-store');
    const { secret, otpauthUri } = bodyOf<{ secret: string; otpauthUri: string }>(enrollment);
    expect(otpauthUri).toContain(`secret=${secret}`);

    const stored = await runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: user.id } }));
    expect(stored.mfaEnabledAt).toBeNull();
    expect(Buffer.from(stored.mfaSecretEnc!).includes(Buffer.from(secret))).toBe(false);

    await apiPost(t.server, '/auth/mfa/confirm').set('Cookie', cookie).send({ code: '000000' }).expect(400);
    const confirmed = await apiPost(t.server, '/auth/mfa/confirm').set('Cookie', cookie).send({ code: totp(secret) }).expect(200);
    const codes = bodyOf<{ recoveryCodes: string[] }>(confirmed).recoveryCodes;
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    const meAfterEnrollment = await apiGet(t.server, '/auth/me').set('Cookie', cookie).expect(200);
    expect(bodyOf<{ mfaEnabled: boolean }>(meAfterEnrollment).mfaEnabled).toBe(true);

    const hashes = await runInTenant(owner, tenant.id, (tx) => tx.mfaRecoveryCode.findMany({ where: { userId: user.id } }));
    expect(hashes).toHaveLength(RECOVERY_CODE_COUNT);
    for (const row of hashes) {
      expect(codes).not.toContain(row.codeHash);
    }
    // The session that confirmed is verified, so it keeps working.
    await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200);

    const all = await auditActions(owner, tenant.id);
    const audits = all.filter((a) => a.actorId === user.id).map((a) => a.action);
    expect(audits).toEqual(expect.arrayContaining(['auth.mfa_enrollment_started', 'auth.mfa_failed', 'auth.mfa_enabled']));
    expect(auditText(all)).not.toContain(secret);
  });

  it('limits a new session to MFA verification until it is verified', async () => {
    const { user, secret } = await enrolledUser();
    const { mfaRequired, cookie } = await login(user.email);
    expect(mfaRequired).toBe(true);

    const gated = await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(403);
    expect(gated.body).toMatchObject({ type: 'urn:task-tracker:problem:mfa-required' });
    await apiPost(t.server, '/auth/consent').set('Cookie', cookie).send({ consentVersion: '1' }).expect(403);
    await apiPost(t.server, '/auth/mfa/enroll').set('Cookie', cookie).expect(403);

    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', cookie).send({ code: '000000' }).expect(400);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', cookie).send({ code: totp(secret) }).expect(204);
    await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200);
  });

  it('lets a pending session log out', async () => {
    const { user } = await enrolledUser();
    const { cookie } = await login(user.email);
    await apiPost(t.server, '/auth/logout').set('Cookie', cookie).expect(204);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', cookie).send({ code: '123456' }).expect(401);
  });

  it('rejects a code that was already used', async () => {
    const { user, secret } = await enrolledUser();
    const code = totp(secret);
    const first = await login(user.email);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', first.cookie).send({ code }).expect(204);
    const second = await login(user.email);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', second.cookie).send({ code }).expect(400);
    t.clock.advance(30_000);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', second.cookie).send({ code: totp(secret) }).expect(204);
  });

  it('accepts each recovery code once', async () => {
    const { user, recoveryCodes } = await enrolledUser();
    const first = await login(user.email);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', first.cookie).send({ recoveryCode: recoveryCodes[0].toUpperCase() }).expect(204);
    const second = await login(user.email);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', second.cookie).send({ recoveryCode: recoveryCodes[0] }).expect(400);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', second.cookie).send({ recoveryCode: recoveryCodes[1] }).expect(204);

    const verified = (await auditActions(owner, tenant.id)).filter((a) => a.action === 'auth.mfa_verified' && a.actorId === user.id);
    expect(verified.map((a) => a.after)).toEqual([
      { method: 'recovery_code', recoveryCodesLeft: RECOVERY_CODE_COUNT - 1 },
      { method: 'recovery_code', recoveryCodesLeft: RECOVERY_CODE_COUNT - 2 },
    ]);
  });

  it('needs exactly one of code and recoveryCode', async () => {
    const { user, secret, recoveryCodes } = await enrolledUser();
    const { cookie } = await login(user.email);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', cookie).send({}).expect(400);
    await apiPost(t.server, '/auth/mfa/verify').set('Cookie', cookie).send({ code: totp(secret), recoveryCode: recoveryCodes[0] }).expect(400);
  });

  it('refuses to enroll again while MFA is on', async () => {
    const { cookie } = await enrolledUser();
    const response = await apiPost(t.server, '/auth/mfa/enroll').set('Cookie', cookie).expect(409);
    expect(response.body).toMatchObject({ type: 'urn:task-tracker:problem:mfa-state' });
  });
});
