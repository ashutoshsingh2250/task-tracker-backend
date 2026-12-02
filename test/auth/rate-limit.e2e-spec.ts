import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { AUTH_ATTEMPT_LIMIT } from '../../src/rate-limit/attempt-limiter.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { apiPost, createTestApp, randomClientIp, type TestApp } from '../support/test-app.js';

const WRONG = 'not the right password';

describe('Attempt limits on login and OTP (Redis store)', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  const login = (identifier: string, password: string, ip = randomClientIp()) =>
    apiPost(t.server, '/auth/login', ip).send({ tenantSlug: tenant.slug, identifier, password });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('blocks an account after 5 failures from any IPs, even with the right password', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    const blocked = await login(user.email, TEST_PASSWORD).expect(429);
    expect(blocked.headers['retry-after']).toMatch(/^\d+$/);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(14 * 60);
    expect(blocked.body).toMatchObject({ type: 'urn:task-tracker:problem:too-many-attempts', status: 429 });
  });

  it('blocks an IP after 5 failures across accounts, including unknown ones', async () => {
    const ip = randomClientIp();
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
      await login(`nobody-${i}@example.test`, WRONG, ip).expect(401);
    }
    await login(user.email, TEST_PASSWORD, ip).expect(429);
    await login(user.email, TEST_PASSWORD).expect(200);
  });

  it('keys the IP limit on the address the proxy saw, whatever the client puts in X-Forwarded-For', async () => {
    const clientIp = randomClientIp();
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
      await login(`spoof-${i}@example.test`, WRONG, `${randomClientIp()}, ${clientIp}`).expect(401);
    }
    await login(user.email, TEST_PASSWORD, `${randomClientIp()}, 10.0.0.1, ${clientIp}`).expect(429);
  });

  it('counts only failures: a successful login is refunded', async () => {
    const user = await seedUser(owner, tenant.id);
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT - 1; i += 1) {
      await login(user.email, WRONG).expect(401);
    }
    await login(user.email, TEST_PASSWORD).expect(200);
    await login(user.email, WRONG).expect(401);
    await login(user.email, TEST_PASSWORD).expect(429);
  });

  it('limits unknown accounts the same way, so a 429 does not reveal whether an account exists', async () => {
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
      await login('ghost@example.test', WRONG).expect(401);
    }
    await login('ghost@example.test', WRONG).expect(429);
  });

  it('limits password reset requests per account, known or unknown', async () => {
    const user = await seedUser(owner, tenant.id);
    for (const identifier of [user.email, 'ghost-reset@example.test']) {
      for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
        await apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: tenant.slug, identifier }).expect(202);
      }
      await apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: tenant.slug, identifier }).expect(429);
    }
  });

  it('limits wrong reset codes per account', async () => {
    const user = await seedUser(owner, tenant.id);
    const confirm = () =>
      apiPost(t.server, '/auth/password-reset/confirm').send({
        tenantSlug: tenant.slug,
        identifier: user.email,
        code: '000000',
        newPassword: 'a brand new password',
      });
    for (let i = 0; i < AUTH_ATTEMPT_LIMIT; i += 1) {
      await confirm().expect(400);
    }
    await confirm().expect(429);
  });
});
