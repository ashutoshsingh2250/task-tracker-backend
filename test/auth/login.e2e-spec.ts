import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PasswordHasher } from '../../src/auth/password-hasher.js';
import { API_PREFIX } from '../../src/bootstrap.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import {
  apiGet,
  apiPost,
  bodyOf,
  createTestApp,
  problemOf,
  randomClientIp,
  sessionCookieFrom,
  TEST_ORIGIN,
  type TestApp,
} from '../support/test-app.js';

type Tenant = Awaited<ReturnType<typeof seedTenant>>;
type User = Awaited<ReturnType<typeof seedUser>>;
type SessionBody = { userId: string; tenantId: string; sessionId: string; hasAttendanceConsent: boolean };

describe('Login, session cookie, and logout', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Tenant;
  let user: User;

  const login = (identifier: string, password = TEST_PASSWORD, slug = tenant.slug) =>
    apiPost(t.server, '/auth/login').send({ tenantSlug: slug, identifier, password });

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    user = await seedUser(owner, tenant.id, { phone: '+919800000001' });
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('signs in with email and password, and the cookie authenticates later requests', async () => {
    const response = await login(user.email.toUpperCase()).expect(200);
    expect(response.body).toEqual({ mfaRequired: false });

    const cookie = sessionCookieFrom(response);
    const session = await apiGet(t.server, '/auth/session').set('Cookie', cookie.header).expect(200);
    const { sessionId, ...ids } = bodyOf<SessionBody>(session);
    expect(ids).toEqual({ userId: user.id, tenantId: tenant.id, hasAttendanceConsent: false });
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);

    const audits = await auditActions(owner, tenant.id, sessionId);
    expect(audits.map((a) => a.action)).toEqual(['auth.login_succeeded']);
    expect(audits[0]).toMatchObject({ actorType: 'USER', actorId: user.id, after: { mfaRequired: false } });
  });

  it('signs in with a phone number', async () => {
    await login('+91 98000 00001').expect(200);
  });

  it('stores only a hash of the token', async () => {
    const token = decodeURIComponent(sessionCookieFrom(await login(user.email).expect(200)).header.split('=')[1]);
    const rows = await runInTenant(owner, tenant.id, (tx) => tx.session.findMany({ where: { userId: user.id } }));
    expect(token.startsWith(`${tenant.id}.`)).toBe(true);
    for (const row of rows) {
      expect(row.tokenHash).not.toContain(token.split('.')[1]);
      expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('sets a __Host- cookie: HttpOnly, SameSite=Lax, Secure, Path=/, no Domain, expiring at the absolute timeout', async () => {
    const before = t.clock.now().getTime();
    const { name, setCookie } = sessionCookieFrom(await login(user.email).expect(200));
    expect(name).toBe('__Host-tt_session');
    const attributes = setCookie.split(';').map((part) => part.trim());
    expect(attributes).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Secure', 'Path=/']));
    expect(attributes.some((a) => a.toLowerCase().startsWith('domain='))).toBe(false);
    const expires = attributes.find((a) => a.startsWith('Expires='));
    const expiresAt = new Date(expires!.slice('Expires='.length)).getTime();
    expect(Math.abs(expiresAt - (before + 12 * 3_600_000))).toBeLessThan(2_000);
  });

  it('ignores the token under the unprefixed development name', async () => {
    const { header } = sessionCookieFrom(await login(user.email).expect(200));
    const token = header.slice(header.indexOf('=') + 1);
    await apiGet(t.server, '/auth/session').set('Cookie', `tt_session=${token}`).expect(401);
    await apiGet(t.server, '/auth/session').set('Cookie', header).expect(200);
  });

  it('creates a new session on every login', async () => {
    const first = sessionCookieFrom(await login(user.email).expect(200)).header;
    const second = sessionCookieFrom(await login(user.email).expect(200)).header;
    expect(first).not.toBe(second);
    const a = await apiGet(t.server, '/auth/session').set('Cookie', first).expect(200);
    const b = await apiGet(t.server, '/auth/session').set('Cookie', second).expect(200);
    expect(bodyOf<SessionBody>(a).sessionId).not.toBe(bodyOf<SessionBody>(b).sessionId);
  });

  it('gives the same error and does the same password work for every kind of failure', async () => {
    const inactive = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
    const invited = await seedUser(owner, tenant.id, { password: null, status: 'INVITED' });
    const verify = vi.spyOn(PasswordHasher.prototype, 'verify');
    const attempts = [
      login(user.email, 'wrong password, long enough'),
      login('nobody@example.test'),
      login(user.email, TEST_PASSWORD, 'no-such-tenant'),
      login(inactive.email),
      login(invited.email),
    ];
    const responses = [];
    for (const attempt of attempts) {
      responses.push(await attempt);
    }
    const verifyCalls = verify.mock.calls.length;
    verify.mockRestore();

    const bodies = responses.map((r) => ({ status: r.status, contentType: r.headers['content-type'], body: problemOf(r) }));
    for (const body of bodies) {
      expect(body).toEqual(bodies[0]);
    }
    expect(bodies[0].contentType).toMatch(/^application\/problem\+json/);
    expect(bodies[0]).toMatchObject({
      status: 401,
      body: {
        type: 'urn:task-tracker:problem:invalid-credentials',
        title: 'Sign-in failed',
        status: 401,
        detail: 'Check your organization, email or phone, and password, then try again.',
        instance: `/${API_PREFIX}/auth/login`,
      },
    });
    expect(verifyCalls).toBe(attempts.length);
    for (const response of responses) {
      expect(response.headers['set-cookie']).toBeUndefined();
    }
  });

  it('audits a failed login without the password or the identifier', async () => {
    await login(user.email, 'wrong password, long enough').expect(401);
    const audits = await auditActions(owner, tenant.id, user.id);
    const failed = audits.filter((a) => a.action === 'auth.login_failed').at(-1);
    expect(failed?.after).toEqual({ reason: 'wrong_password' });
    expect(auditText(failed)).not.toContain('wrong password');
    expect(auditText(failed)).not.toContain(user.email);
  });

  it('logs out: revokes the session, clears the cookie, and audits', async () => {
    const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
    const { sessionId } = bodyOf<SessionBody>(await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200));

    const response = await apiPost(t.server, '/auth/logout').set('Cookie', cookie).expect(204);
    expect(([] as string[]).concat(response.headers['set-cookie'] ?? []).join()).toMatch(/__Host-tt_session=;.*Expires=Thu, 01 Jan 1970/);
    await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(401);

    const audits = await auditActions(owner, tenant.id, sessionId);
    expect(audits.map((a) => a.action)).toEqual(['auth.login_succeeded', 'auth.logout']);
  });

  it('rejects a request without a session as Problem Details', async () => {
    const response = await apiGet(t.server, '/auth/session').expect(401);
    expect(response.body).toMatchObject({ type: 'urn:task-tracker:problem:unauthenticated', status: 401 });
  });

  it('validates the body and lists the invalid fields', async () => {
    const response = await apiPost(t.server, '/auth/login').send({ tenantSlug: 'Bad Slug!', identifier: '', extra: 1 }).expect(400);
    const problem = problemOf(response);
    expect(problem.type).toBe('urn:task-tracker:problem:validation-failed');
    expect(problem.errors?.map((e) => e.field).sort()).toEqual(
      ['extra', 'identifier', 'password', 'tenantSlug'].sort(),
    );
  });

  describe('CSRF origin check', () => {
    const body = () => ({ tenantSlug: tenant.slug, identifier: user.email, password: TEST_PASSWORD });

    it('rejects a state-changing request without Origin or Referer', async () => {
      const response = await request(t.server)
        .post(`/${API_PREFIX}/auth/login`)
        .set('X-Forwarded-For', randomClientIp())
        .send(body())
        .expect(403);
      expect(response.body).toMatchObject({ type: 'urn:task-tracker:problem:cross-origin-request', status: 403 });
      expect(response.headers['set-cookie']).toBeUndefined();
    });

    it('rejects a signed-in state-changing request without Origin or Referer, and keeps the session', async () => {
      const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
      const response = await request(t.server).post(`/${API_PREFIX}/auth/logout`).set('Cookie', cookie).expect(403);
      expect(problemOf(response).type).toBe('urn:task-tracker:problem:cross-origin-request');
      await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200);
    });

    it('rejects Origin: null, which sandboxed and privacy-redirected requests send', async () => {
      await request(t.server)
        .post(`/${API_PREFIX}/auth/login`)
        .set('Origin', 'null')
        .set('Referer', `${TEST_ORIGIN}/`)
        .send(body())
        .expect(403);
    });

    it('rejects another Origin', async () => {
      await request(t.server)
        .post(`/${API_PREFIX}/auth/login`)
        .set('Origin', 'https://evil.example')
        .set('Referer', `${TEST_ORIGIN}/t/${tenant.slug}/login`)
        .send(body())
        .expect(403);
    });

    it('accepts a matching Referer when Origin is missing', async () => {
      await request(t.server)
        .post(`/${API_PREFIX}/auth/login`)
        .set('Referer', `${TEST_ORIGIN}/t/${tenant.slug}/login`)
        .set('X-Forwarded-For', randomClientIp())
        .send(body())
        .expect(200);
    });

    it('does not let a cross-origin request log a session out', async () => {
      const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
      await request(t.server)
        .post(`/${API_PREFIX}/auth/logout`)
        .set('Origin', 'https://evil.example')
        .set('Cookie', cookie)
        .expect(403);
      await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200);
    });

    it('lets GET through without an Origin', async () => {
      const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
      await request(t.server).get(`/${API_PREFIX}/auth/session`).set('Cookie', cookie).expect(200);
    });
  });

  describe('consent', () => {
    it('records consentVersion and consentAt for the signed-in user, with an audit row', async () => {
      const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
      expect(bodyOf<SessionBody>(await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200)).hasAttendanceConsent).toBe(false);
      await apiPost(t.server, '/auth/consent').set('Cookie', cookie).send({ consentVersion: '2026-12-01' }).expect(204);
      expect(bodyOf<SessionBody>(await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(200)).hasAttendanceConsent).toBe(true);

      const stored = await runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: user.id } }));
      expect(stored.consentVersion).toBe('2026-12-01');
      expect(stored.consentAt?.getTime()).toBe(t.clock.now().getTime());
      const audit = (await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'user.consent_recorded');
      expect(audit.at(-1)?.after).toEqual({ consentVersion: '2026-12-01', consentAt: t.clock.now().toISOString() });
    });

    it('needs a session and a valid version', async () => {
      await apiPost(t.server, '/auth/consent').send({ consentVersion: '1' }).expect(401);
      const cookie = sessionCookieFrom(await login(user.email).expect(200)).header;
      const response = await apiPost(t.server, '/auth/consent').set('Cookie', cookie).send({ consentVersion: 'v 1; drop' }).expect(400);
      expect(problemOf(response).errors?.[0].field).toBe('consentVersion');
    });
  });
});

describe('Session cookie in local development', () => {
  it('uses tt_session without Secure, because local development runs on plain http', async () => {
    const t = await createTestApp({ env: { NODE_ENV: 'development', APP_BASE_URL: TEST_ORIGIN } });
    const owner = ownerClient();
    try {
      const tenant = await seedTenant(owner);
      const user = await seedUser(owner, tenant.id);
      const response = await apiPost(t.server, '/auth/login')
        .send({ tenantSlug: tenant.slug, identifier: user.email, password: TEST_PASSWORD })
        .expect(200);
      const { name, setCookie } = sessionCookieFrom(response);
      expect(name).toBe('tt_session');
      const attributes = setCookie.split(';').map((part) => part.trim());
      expect(attributes).toEqual(expect.arrayContaining(['HttpOnly', 'SameSite=Lax', 'Path=/']));
      expect(attributes).not.toContain('Secure');
    } finally {
      await Promise.all([t.close(), owner.$disconnect()]);
    }
  });
});
