import { Controller, Get } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Public } from '../../src/auth/auth-context.js';
import { API_PREFIX } from '../../src/bootstrap.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { RequirePermission } from '../../src/rbac/rbac.decorators.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { registeredRoutes } from '../support/routes.js';
import { apiGet, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

@Controller('e2e-unmarked')
class UnmarkedController {
  @Get()
  unmarked() {
    return { reached: true };
  }

  @Public()
  @RequirePermission('users:read')
  @Get('conflicting')
  conflicting() {
    return { reached: true };
  }
}

/**
 * Express entries that are not controller handlers: Swagger UI and the document (served outside Nest, no
 * guards), and the catch-all binding of Nest middleware (LoggerModule's forRoutes('*')), which only passes on.
 */
const NON_NEST_ROUTES = [
  new RegExp(`^/${API_PREFIX}/docs`),
  new RegExp(`^/${API_PREFIX}/openapi\\.json$`),
  new RegExp(`^/${API_PREFIX}\\{/\\*splat\\}$`),
];

interface ExpressLayer {
  route?: { path: string; methods: Record<string, boolean> };
}

describe('Route coverage', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({ imports: [DiscoveryModule] });
  });

  afterAll(async () => {
    await t.close();
  });

  it('gives every registered route exactly one of @Public(), @AnyAuthenticated(), or @RequirePermission()', () => {
    const routes = registeredRoutes(t.app);
    expect(routes.length).toBeGreaterThan(10);
    const uncovered = routes
      .filter((route) => route.access.kind === 'unmarked' || route.access.kind === 'conflicting')
      .map((route) => `${route.method.toUpperCase()} ${route.path} (${route.handler}): ${route.access.kind}`);
    expect(uncovered).toEqual([]);
  });

  it('finds the same routes Express serves, so none is missed by discovery', () => {
    const discovered = new Set(registeredRoutes(t.app).map((r) => `${r.method} /${API_PREFIX}${r.path}`));
    const router = (t.app.getHttpAdapter().getInstance() as { router: { stack: ExpressLayer[] } }).router;
    const served = router.stack
      .filter((layer) => layer.route)
      .flatMap((layer) => Object.keys(layer.route!.methods).map((method) => ({ method, path: layer.route!.path })))
      .filter(({ path }) => !NON_NEST_ROUTES.some((pattern) => pattern.test(path)))
      .map(({ method, path }) => `${method} ${path}`);
    expect(served.length).toBeGreaterThan(10);
    expect(served.filter((route) => !discovered.has(route))).toEqual([]);
  });

  it('marks the auth routes as the spec intends', () => {
    const byRoute = Object.fromEntries(registeredRoutes(t.app).map((r) => [`${r.method.toUpperCase()} ${r.path}`, r.access]));
    expect(byRoute).toMatchObject({
      'POST /auth/login': { kind: 'public' },
      'POST /auth/password-reset/request': { kind: 'public' },
      'POST /auth/password-reset/confirm': { kind: 'public' },
      'POST /auth/logout': { kind: 'any-authenticated' },
      'GET /auth/session': { kind: 'any-authenticated' },
      'GET /auth/me': { kind: 'any-authenticated' },
      'POST /auth/consent': { kind: 'any-authenticated' },
      'POST /auth/mfa/enroll': { kind: 'any-authenticated' },
      'POST /auth/mfa/confirm': { kind: 'any-authenticated' },
      'POST /auth/mfa/verify': { kind: 'any-authenticated' },
      'GET /admin/roles': { kind: 'permission', permissions: ['roles:manage'] },
      'POST /admin/users/:userId/unlock': { kind: 'permission', permissions: ['users:write'] },
    });
  });
});

describe('Runtime denial of unmarked routes', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let cookie: string;

  beforeAll(async () => {
    t = await createTestApp({ controllers: [UnmarkedController] });
    owner = ownerClient();
    const tenant = await seedTenant(owner);
    ({ cookie } = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN'));
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('denies a route with no marker, even to a Tenant Admin', async () => {
    const response = await apiGet(t.server, '/e2e-unmarked').set('Cookie', cookie).expect(403);
    expect(problemOf(response).type).toBe('urn:task-tracker:problem:permission-denied');
  });

  it('denies a route with conflicting markers', async () => {
    await apiGet(t.server, '/e2e-unmarked/conflicting').set('Cookie', cookie).expect(403);
  });

  it('still asks an anonymous caller to sign in first', async () => {
    await apiGet(t.server, '/e2e-unmarked').expect(401);
  });
});