import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuthService } from '../../src/auth/auth.service.js';
import { DEFAULT_AUTO_UNLOCK_MINUTES, LOCKOUT_THRESHOLD } from '../../src/auth/lockout.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { apiGet, apiPost, createTestApp, problemOf, sessionCookieFrom, type TestApp } from '../support/test-app.js';

const WRONG = 'not the right password';

// The per-account limit (5 per 15 minutes) would stop these tests first, so this app turns it off.
describe('Account lockout', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  const login = (identifier: string, password: string) =>
    apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier, password });
  const storedUser = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id } }));

  beforeAll(async () => {
    t = await createTestApp({ attemptLimits: false });
    owner = ownerClient();
    tenant = await seedTenant(owner);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it(`locks the account after ${LOCKOUT_THRESHOLD} consecutive failures and ends its sessions`, async () => {
    const user = await seedUser(owner, tenant.id);
    const cookie = sessionCookieFrom(await login(user.email, TEST_PASSWORD).expect(200)).header;

    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    expect((await storedUser(user.id)).lockedAt).toBeNull();
    await login(user.email, WRONG).expect(401);

    const locked = await storedUser(user.id);
    expect(locked.lockedAt).not.toBeNull();
    expect(locked.failedLoginCount).toBe(LOCKOUT_THRESHOLD);
    await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(401);

    const lockouts = (await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'auth.lockout');
    expect(lockouts).toHaveLength(1);
    expect(lockouts[0].after).toMatchObject({ failedLoginCount: LOCKOUT_THRESHOLD, sessionsRevoked: 1 });
  });

  it('rejects the right password on a locked account with the same error as a wrong one', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    const right = await login(user.email, TEST_PASSWORD).expect(401);
    const wrong = await login(user.email, WRONG).expect(401);
    expect(problemOf(right)).toEqual(problemOf(wrong));
    expect((await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'auth.lockout')).toHaveLength(1);
  });

  it('resets the failure count on a successful login', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < LOCKOUT_THRESHOLD - 1; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    await login(user.email, TEST_PASSWORD).expect(200);
    expect((await storedUser(user.id)).failedLoginCount).toBe(0);
    await login(user.email, WRONG).expect(401);
    expect((await storedUser(user.id)).lockedAt).toBeNull();
  });

  it('unlocks through the service method, with an audit row', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    const auth = t.app.get(AuthService);
    await expect(auth.unlockAccount(tenant.id, user.id, { actorType: 'SYSTEM', source: 'test' })).resolves.toBe('unlocked');
    await expect(auth.unlockAccount(tenant.id, user.id, { actorType: 'SYSTEM', source: 'test' })).resolves.toBe('not-locked');

    const unlocked = await storedUser(user.id);
    expect(unlocked).toMatchObject({ lockedAt: null, failedLoginCount: 0 });
    await login(user.email, TEST_PASSWORD).expect(200);

    const audit = (await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'auth.account_unlocked');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', after: { lockedAt: null, failedLoginCount: 0, source: 'test' } });
  });

  it(`unlocks by itself after ${DEFAULT_AUTO_UNLOCK_MINUTES} minutes, with a SYSTEM audit row`, async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    t.clock.advance((DEFAULT_AUTO_UNLOCK_MINUTES - 1) * 60_000);
    await login(user.email, TEST_PASSWORD).expect(401);
    expect((await storedUser(user.id)).lockedAt).not.toBeNull();

    t.clock.advance(60_000);
    await login(user.email, TEST_PASSWORD).expect(200);
    expect(await storedUser(user.id)).toMatchObject({ lockedAt: null, failedLoginCount: 0 });

    const audit = (await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'auth.account_unlocked');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: 'SYSTEM', actorId: null, after: { source: 'auto-unlock' } });
  });

  it('starts counting from zero after an automatic unlock, so one wrong password does not lock again', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    t.clock.advance(DEFAULT_AUTO_UNLOCK_MINUTES * 60_000);
    await login(user.email, WRONG).expect(401);
    expect(await storedUser(user.id)).toMatchObject({ lockedAt: null, failedLoginCount: 1 });
    await login(user.email, TEST_PASSWORD).expect(200);
  });

  it('follows the tenant setting, and 0 leaves only the admin unlock', async () => {
    const custom = await seedTenant(owner, { lockout: { autoUnlockMinutes: 5 } });
    const manual = await seedTenant(owner, { lockout: { autoUnlockMinutes: 0 } });
    for (const [target, minutes, status] of [
      [custom, 5, 200],
      [manual, 24 * 60, 401],
    ] as const) {
      const user = await seedUser(owner, target.id);
      const attempt = (password: string) =>
        apiPost(t.server, '/auth/login').send({ tenantSlug: target.slug, identifier: user.email, password });
      for (let i = 0; i < LOCKOUT_THRESHOLD; i += 1) {
        await attempt(WRONG).expect(401);
      }
      t.clock.advance(minutes * 60_000);
      await attempt(TEST_PASSWORD).expect(status);
    }
  }, 15_000); // 22 sequential logins, each one Argon2id verification

  it('does not unlock a user of another tenant', async () => {
    const other = await seedTenant(owner);
    const user = await seedUser(owner, tenant.id);
    await expect(t.app.get(AuthService).unlockAccount(other.id, user.id, { actorType: 'SYSTEM', source: 'test' })).resolves.toBe(
      'not-found',
    );
  });
});
