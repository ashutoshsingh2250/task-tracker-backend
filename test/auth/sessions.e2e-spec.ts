import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { apiGet, apiPost, createTestApp, sessionCookieFrom, type TestApp } from '../support/test-app.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe('Session lifetime and limits', () => {
  let t: TestApp;
  let owner: PrismaClient;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  async function signedIn(settings?: object) {
    const tenant = await seedTenant(owner, settings);
    const user = await seedUser(owner, tenant.id);
    const cookie = await loginCookie(tenant.slug, user.email);
    return { tenant, user, cookie };
  }

  async function loginCookie(slug: string, email: string): Promise<string> {
    const response = await apiPost(t.server, '/auth/login').send({ tenantSlug: slug, identifier: email, password: TEST_PASSWORD }).expect(200);
    return sessionCookieFrom(response).header;
  }

  const sessionStatus = async (cookie: string) => (await apiGet(t.server, '/auth/session').set('Cookie', cookie)).status;

  it('expires after 30 minutes without activity', async () => {
    const { cookie } = await signedIn();
    t.clock.advance(29 * MINUTE);
    expect(await sessionStatus(cookie)).toBe(200);
    t.clock.advance(30 * MINUTE + 1);
    expect(await sessionStatus(cookie)).toBe(401);
  });

  it('stays alive while used, until the 12-hour absolute timeout', async () => {
    const { cookie } = await signedIn();
    for (let elapsed = 25 * MINUTE; elapsed < 12 * HOUR; elapsed += 25 * MINUTE) {
      t.clock.advance(25 * MINUTE);
      expect(await sessionStatus(cookie)).toBe(200);
    }
    t.clock.advance(25 * MINUTE);
    expect(await sessionStatus(cookie)).toBe(401);
  });

  it("uses the tenant's own session policy", async () => {
    const { cookie } = await signedIn({ session: { idleMinutes: 10 } });
    t.clock.advance(10 * MINUTE + 1);
    expect(await sessionStatus(cookie)).toBe(401);
  });

  it('allows 5 concurrent sessions and revokes the oldest on the 6th login', async () => {
    const { tenant, user, cookie: first } = await signedIn();
    const others: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      t.clock.advance(1_000);
      others.push(await loginCookie(tenant.slug, user.email));
    }

    expect(await sessionStatus(first)).toBe(401);
    for (const cookie of others) {
      expect(await sessionStatus(cookie)).toBe(200);
    }
    const sessions = await runInTenant(owner, tenant.id, (tx) =>
      tx.session.findMany({ where: { userId: user.id }, orderBy: { createdAt: 'asc' } }),
    );
    expect(sessions.map((s) => s.revokedAt !== null)).toEqual([true, false, false, false, false, false]);
    const lastLogin = (await auditActions(owner, tenant.id)).filter((a) => a.action === 'auth.login_succeeded').at(-1);
    expect(lastLogin?.after).toMatchObject({ sessionsRevoked: 1 });
  });

  it("does not reach another tenant's session when the token's tenant prefix is edited", async () => {
    const a = await signedIn();
    const b = await signedIn();
    const [, randomA] = decodeURIComponent(a.cookie.split('=')[1]).split('.');
    const [, randomB] = decodeURIComponent(b.cookie.split('=')[1]).split('.');

    // A's random part under B's tenant id, and B's random part under A's tenant id.
    expect(await sessionStatus(`__Host-tt_session=${b.tenant.id}.${randomA}`)).toBe(401);
    expect(await sessionStatus(`__Host-tt_session=${a.tenant.id}.${randomB}`)).toBe(401);
    // The originals still work, so the 401s above are from the edit.
    expect(await sessionStatus(a.cookie)).toBe(200);
    expect(await sessionStatus(b.cookie)).toBe(200);
  });

  it('rejects malformed tokens without a database lookup error', async () => {
    for (const cookie of ['__Host-tt_session=', '__Host-tt_session=garbage', `__Host-tt_session=${'x'.repeat(5000)}`, '__Host-tt_session=00000000-0000-0000-0000-000000000000.short']) {
      expect(await sessionStatus(cookie)).toBe(401);
    }
  });

  it('ends sessions of a deactivated user', async () => {
    const { tenant, user, cookie } = await signedIn();
    await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: user.id }, data: { status: 'DEACTIVATED' } }));
    expect(await sessionStatus(cookie)).toBe(401);
  });
});
