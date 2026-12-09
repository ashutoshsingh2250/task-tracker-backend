import { Logger } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { closedPort } from '../support/closed-port.js';
import { apiGet, apiPost, createTestApp, problemOf, sessionCookieFrom, type TestApp, testSecrets } from '../support/test-app.js';

describe('While Redis is unreachable', () => {
  // Same secrets in both apps, so a session created while Redis was up is valid in the outage app.
  const secrets = testSecrets();
  let healthy: TestApp;
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let user: Awaited<ReturnType<typeof seedUser>>;

  beforeAll(async () => {
    healthy = await createTestApp({ secrets });
    t = await createTestApp({ secrets, env: { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` } });
    owner = ownerClient();
    tenant = await seedTenant(owner);
    user = await seedUser(owner, tenant.id);
  }, 30_000);

  afterAll(async () => {
    await Promise.all([closeWithin(healthy), closeWithin(t), owner?.$disconnect()]);
  }, 30_000);

  const signInWhileRedisWasUp = async () =>
    sessionCookieFrom(
      await apiPost(healthy.server, '/auth/login')
        .send({ tenantSlug: tenant.slug, identifier: user.email, password: TEST_PASSWORD })
        .expect(200),
    ).header;

  describe('auth routes fail closed', () => {
    it('refuses login with the right password: 503 Problem Details and no session', async () => {
      const before = await runInTenant(owner, tenant.id, (tx) => tx.session.count({ where: { userId: user.id } }));
      const auditsBefore = (await auditActions(owner, tenant.id, user.id)).length;
      const started = Date.now();
      const response = await apiPost(t.server, '/auth/login')
        .send({ tenantSlug: tenant.slug, identifier: user.email, password: TEST_PASSWORD })
        .expect(503);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(problemOf(response)).toMatchObject({ type: 'urn:task-tracker:problem:rate-limit-unavailable', status: 503 });
      expect(response.headers['retry-after']).toBe('60');
      expect(response.headers['set-cookie']).toBeUndefined();

      expect(await runInTenant(owner, tenant.id, (tx) => tx.session.count({ where: { userId: user.id } }))).toBe(before);
      expect(await auditActions(owner, tenant.id, user.id)).toHaveLength(auditsBefore);
    });

    it('refuses password reset requests and confirmations, so no code is sent or tried', async () => {
      await apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: tenant.slug, identifier: user.email }).expect(503);
      await apiPost(t.server, '/auth/password-reset/confirm')
        .send({ tenantSlug: tenant.slug, identifier: user.email, code: '000000', newPassword: 'a brand new password' })
        .expect(503);
      expect(t.inbox.sent).toEqual([]);
    });

    it('refuses every MFA route, with or without a session', async () => {
      const cookie = await signInWhileRedisWasUp();
      for (const path of ['/auth/mfa/enroll', '/auth/mfa/confirm', '/auth/mfa/verify']) {
        await apiPost(t.server, path).send({ code: '000000' }).expect(503);
        await apiPost(t.server, path).set('Cookie', cookie).send({ code: '000000' }).expect(503);
      }
    });
  });

  describe('other routes fail open', () => {
    it('serves authenticated routes without the global limit, and logs an error', async () => {
      const error = vi.spyOn(Logger.prototype, 'error');
      try {
        const cookie = await signInWhileRedisWasUp();
        const session = await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200);
        expect(session.headers['ratelimit-limit']).toBeUndefined();
        await apiPost(t.server, '/auth/consent').set('Cookie', cookie).send({ consentVersion: '2026-12-01' }).expect(204);
        await apiPost(t.server, '/auth/logout').set('Cookie', cookie).expect(204);
        await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(401);

        const messages = error.mock.calls.map(([message]) => String(message));
        for (const route of ['GET /api/v1/auth/session', 'POST /api/v1/auth/consent', 'POST /api/v1/auth/logout']) {
          expect(messages.some((m) => m.includes(`${route} served without the global limit`)), route).toBe(true);
        }
      } finally {
        error.mockRestore();
      }
    });
  });
});

async function closeWithin(app: TestApp | undefined): Promise<void> {
  if (!app) return;
  await Promise.race([app.close(), new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
}
