import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OTP_MAX_ATTEMPTS } from '../../src/auth/otp/otp-code.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { apiGet, apiPost, createTestApp, problemOf, sessionCookieFrom, type TestApp } from '../support/test-app.js';

const NEW_PASSWORD = 'a completely new passphrase';

describe('Password reset by OTP', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  const requestReset = (identifier: string, slug = tenant.slug) =>
    apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: slug, identifier });
  const confirmReset = (identifier: string, code: string, newPassword = NEW_PASSWORD) =>
    apiPost(t.server, '/auth/password-reset/confirm').send({ tenantSlug: tenant.slug, identifier, code, newPassword });
  const login = (identifier: string, password: string) =>
    apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier, password });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('answers a reset request the same way whether or not the account exists', async () => {
    const user = await seedUser(owner, tenant.id);
    const sentBefore = t.inbox.sent.length;
    const responses = [
      await requestReset(user.email),
      await requestReset('nobody@example.test'),
      await requestReset(user.email, 'no-such-tenant'),
    ];
    for (const response of responses) {
      expect(response.status).toBe(202);
      expect(response.text).toBe('');
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    expect(t.inbox.sent.slice(sentBefore).map((s) => s.recipient)).toEqual([user.email]);
  });

  it('stores only a hash of the code, and audits without it', async () => {
    const user = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    const code = t.inbox.latestCodeFor(user.email)!;
    expect(code).toMatch(/^\d{6}$/);

    const otp = await runInTenant(owner, tenant.id, (tx) => tx.otpCode.findFirstOrThrow({ where: { userId: user.id } }));
    expect(otp.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(otp.expiresAt.getTime() - t.clock.now().getTime()).toBe(10 * 60_000);
    const audits = await auditActions(owner, tenant.id);
    const related = audits.filter((a) => a.entityId === otp.id).map((a) => a.action);
    expect(related).toEqual(['auth.password_reset_requested', 'auth.otp_issued']);
    expect(auditText(audits)).not.toContain(code);
  });

  it('resets the password with the code and revokes every session', async () => {
    const user = await seedUser(owner, tenant.id);
    const cookies = [
      sessionCookieFrom(await login(user.email, TEST_PASSWORD).expect(200)).header,
      sessionCookieFrom(await login(user.email, TEST_PASSWORD).expect(200)).header,
    ];
    await requestReset(user.email).expect(202);
    await confirmReset(user.email, t.inbox.latestCodeFor(user.email)!).expect(204);

    for (const cookie of cookies) {
      await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(401);
    }
    await login(user.email, TEST_PASSWORD).expect(401);
    await login(user.email, NEW_PASSWORD).expect(200);
    const reset = (await auditActions(owner, tenant.id, user.id)).find((a) => a.action === 'auth.password_reset');
    expect(reset?.after).toEqual({ sessionsRevoked: 2 });
  });

  it('accepts a code once', async () => {
    const user = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    const code = t.inbox.latestCodeFor(user.email)!;
    await confirmReset(user.email, code).expect(204);
    await confirmReset(user.email, code, 'yet another new passphrase').expect(400);
  });

  it('rejects a code after 10 minutes', async () => {
    const user = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    t.clock.advance(10 * 60_000 + 1);
    await confirmReset(user.email, t.inbox.latestCodeFor(user.email)!).expect(400);
  });

  it('invalidates the previous code when a new one is requested', async () => {
    const user = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    const first = t.inbox.latestCodeFor(user.email)!;
    await requestReset(user.email).expect(202);
    const second = t.inbox.latestCodeFor(user.email)!;
    if (first !== second) {
      await confirmReset(user.email, first).expect(400);
    }
    await confirmReset(user.email, second).expect(204);
  });

  it('gives the same error for a wrong code, an unknown account, and an account without a code', async () => {
    const user = await seedUser(owner, tenant.id);
    const noCode = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    const code = t.inbox.latestCodeFor(user.email)!;
    const wrongCode = code === '000000' ? '000001' : '000000';
    const responses = [
      await confirmReset(user.email, wrongCode),
      await confirmReset('nobody@example.test', wrongCode),
      await confirmReset(noCode.email, wrongCode),
    ];
    for (const response of responses) {
      expect(response.status).toBe(400);
      expect(problemOf(response)).toEqual(problemOf(responses[0]));
    }
    expect(problemOf(responses[0]).type).toBe('urn:task-tracker:problem:invalid-otp');
  });

  it('applies the password policy, including not equal to the email', async () => {
    const user = await seedUser(owner, tenant.id);
    await requestReset(user.email).expect(202);
    const code = t.inbox.latestCodeFor(user.email)!;

    const short = await confirmReset(user.email, code, 'too short').expect(400);
    expect(problemOf(short)).toMatchObject({ type: 'urn:task-tracker:problem:validation-failed', errors: [{ field: 'newPassword' }] });
    await confirmReset(user.email, code, user.email.toUpperCase()).expect(400);
    await confirmReset(user.email, code).expect(204);
  });

  it('activates an invited user on first password set', async () => {
    const invited = await seedUser(owner, tenant.id, { password: null, status: 'INVITED' });
    await login(invited.email, NEW_PASSWORD).expect(401);
    await requestReset(invited.email).expect(202);
    await confirmReset(invited.email, t.inbox.latestCodeFor(invited.email)!).expect(204);
    await login(invited.email, NEW_PASSWORD).expect(200);
    const stored = await runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: invited.id } }));
    expect(stored.status).toBe('ACTIVE');
  });

  it('does not send codes to deactivated users', async () => {
    const inactive = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
    await requestReset(inactive.email).expect(202);
    expect(t.inbox.latestCodeFor(inactive.email)).toBeUndefined();
  });
});

describe('OTP attempt limit per code', () => {
  it(`invalidates a code after ${OTP_MAX_ATTEMPTS} wrong attempts`, async () => {
    // Without the per-account limit, which would stop at 5 failures first.
    const t = await createTestApp({ attemptLimits: false });
    const owner = ownerClient();
    try {
      const tenant = await seedTenant(owner);
      const user = await seedUser(owner, tenant.id);
      await apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: tenant.slug, identifier: user.email }).expect(202);
      const code = t.inbox.latestCodeFor(user.email)!;
      const wrongCode = code === '000000' ? '000001' : '000000';
      const confirm = (value: string) =>
        apiPost(t.server, '/auth/password-reset/confirm').send({
          tenantSlug: tenant.slug,
          identifier: user.email,
          code: value,
          newPassword: NEW_PASSWORD,
        });
      for (let i = 0; i < OTP_MAX_ATTEMPTS; i += 1) {
        await confirm(wrongCode).expect(400);
      }
      await confirm(code).expect(400);
      const otp = await runInTenant(owner, tenant.id, (tx) => tx.otpCode.findFirstOrThrow({ where: { userId: user.id } }));
      expect(otp.attempts).toBe(OTP_MAX_ATTEMPTS);
      expect(otp.consumedAt).toBeInstanceOf(Date);
    } finally {
      await Promise.all([t.close(), owner.$disconnect()]);
    }
  });
});
