import { DiscoveryModule } from '@nestjs/core';
import type { Response } from 'supertest';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit, listAll } from '../support/org-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { registeredRoutes } from '../support/routes.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

/** Tenant B's org units, as seen from tenant A. */
describe('Org structure tenant isolation', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Awaited<ReturnType<typeof seedTenant>>;
  let b: Awaited<ReturnType<typeof seedTenant>>;
  let adminA: Awaited<ReturnType<typeof seedSignedInUser>>;
  const bIds = {} as { entity: string; site: string; department: string; team: string; user: string };
  const tested = new Set<string>();

  const record = (method: string, path: string) => tested.add(`${method} ${path}`);

  beforeAll(async () => {
    t = await createTestApp({ imports: [DiscoveryModule] });
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedTenant(owner);
    b = await seedTenant(owner);
    adminA = await seedSignedInUser(owner, t.server, a, 'TENANT_ADMIN');
    const adminB = await seedSignedInUser(owner, t.server, b, 'TENANT_ADMIN');
    bIds.entity = await createUnit(t.server, adminB.cookie, 'legal-entities', {});
    bIds.site = await createUnit(t.server, adminB.cookie, 'sites', { legalEntityId: bIds.entity });
    bIds.department = await createUnit(t.server, adminB.cookie, 'departments', {});
    bIds.team = await createUnit(t.server, adminB.cookie, 'teams', { departmentId: bIds.department });
    bIds.user = (await seedUser(owner, b.id)).id;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it.each([
    ['legal-entities', 'legalEntityId', 'entity'],
    ['sites', 'siteId', 'site'],
    ['departments', 'departmentId', 'department'],
    ['teams', 'teamId', 'team'],
  ] as const)("answers 404 for tenant B's %s and changes nothing", async (collection, param, key) => {
    const cookie = adminA.cookie;
    const id = bIds[key];
    await apiGet(t.server, `/${collection}/${id}`).set('Cookie', cookie).expect(404);
    await apiPatch(t.server, `/${collection}/${id}`).set('Cookie', cookie).send({ name: 'Taken over' }).expect(404);
    await apiDelete(t.server, `/${collection}/${id}`).set('Cookie', cookie).expect(404);
    const listed = await listAll<{ id: string }>(t.server, cookie, `/${collection}`);
    expect(listed.map((u) => u.id)).not.toContain(id);
    for (const method of ['get', 'patch', 'delete']) {
      record(method, `/${collection}/:${param}`);
    }
    record('get', `/${collection}`);
  });

  it("does not let tenant A attach units to tenant B's parents or managers", async () => {
    const cookie = adminA.cookie;
    const fieldOf = async (response: Promise<Response>) => problemOf(await response).errors?.map((e) => e.field);

    expect(await fieldOf(apiPost(t.server, '/sites').set('Cookie', cookie).send({ name: 'Planted', timezone: 'UTC', legalEntityId: bIds.entity }).expect(400))).toEqual(['legalEntityId']);
    expect(await fieldOf(apiPost(t.server, '/departments').set('Cookie', cookie).send({ name: 'Planted', parentId: bIds.department }).expect(400))).toEqual(['parentId']);
    expect(await fieldOf(apiPost(t.server, '/teams').set('Cookie', cookie).send({ name: 'Planted', departmentId: bIds.department }).expect(400))).toEqual(['departmentId']);
    expect(await fieldOf(apiPost(t.server, '/teams').set('Cookie', cookie).send({ name: 'Planted', managerId: bIds.user }).expect(400))).toEqual(['managerId']);
    await apiPost(t.server, '/legal-entities').set('Cookie', cookie).send({ name: 'A entity' }).expect(201);
    for (const collection of ['legal-entities', 'sites', 'departments', 'teams']) {
      record('post', `/${collection}`);
    }

    const siteA = await createUnit(t.server, cookie, 'sites', {});
    const departmentA = await createUnit(t.server, cookie, 'departments', {});
    const teamA = await createUnit(t.server, cookie, 'teams', {});
    await apiPatch(t.server, `/sites/${siteA}`).set('Cookie', cookie).send({ legalEntityId: bIds.entity }).expect(400);
    await apiPatch(t.server, `/departments/${departmentA}`).set('Cookie', cookie).send({ parentId: bIds.department }).expect(400);
    await apiPatch(t.server, `/teams/${teamA}`).set('Cookie', cookie).send({ departmentId: bIds.department }).expect(400);
    await apiPatch(t.server, `/teams/${teamA}`).set('Cookie', cookie).send({ managerId: bIds.user }).expect(400);
  });

  it("leaves tenant B's units out of tenant A's org tree", async () => {
    const tree = bodyOf<object>(await apiGet(t.server, '/org-tree').set('Cookie', adminA.cookie).expect(200));
    const text = JSON.stringify(tree);
    for (const id of Object.values(bIds)) {
      expect(text).not.toContain(id);
    }
    record('get', '/org-tree');
  });

  it('covers every org structure route', () => {
    const orgRoutes = registeredRoutes(t.app)
      .filter((route) => /^\/(legal-entities|sites|departments|teams|org-tree)(\/:[A-Za-z]+)?$/.test(route.path))
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(orgRoutes).toHaveLength(21);
    expect([...tested].sort()).toEqual(orgRoutes);
  });

  it("keeps tenant B's rows invisible and unwritable from tenant A's context, and from no context", async () => {
    const reads = await prisma.withTenant(a.id, (tx) =>
      Promise.all([
        tx.legalEntity.findMany({ where: { id: bIds.entity } }),
        tx.site.findMany({ where: { id: bIds.site } }),
        tx.department.findMany({ where: { id: bIds.department } }),
        tx.team.findMany({ where: { id: bIds.team } }),
      ]),
    );
    expect(reads).toEqual([[], [], [], []]);

    const updates = await prisma.withTenant(a.id, (tx) =>
      Promise.all([
        tx.legalEntity.updateMany({ where: { id: bIds.entity }, data: { deletedAt: new Date() } }),
        tx.site.updateMany({ where: { id: bIds.site }, data: { name: 'Taken over' } }),
        tx.department.updateMany({ where: { id: bIds.department }, data: { name: 'Taken over' } }),
        tx.team.updateMany({ where: { id: bIds.team }, data: { managerId: adminA.user.id } }),
      ]),
    );
    expect(updates.map((u) => u.count)).toEqual([0, 0, 0, 0]);

    await expect(
      prisma.withTenant(a.id, (tx) => tx.site.create({ data: { tenantId: b.id, name: 'Planted', timezone: 'UTC' } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) => tx.department.create({ data: { tenantId: b.id, name: 'Planted' } })),
    ).rejects.toThrow(/row-level security policy/);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, b.id, (tx) => tx.site.count());
      const noContext = [await app.legalEntity.count(), await app.site.count(), await app.department.count(), await app.team.count()];
      expect(noContext).toEqual([0, 0, 0, 0]);
    } finally {
      await app.$disconnect();
    }

    const intact = await prisma.withTenant(b.id, (tx) =>
      Promise.all([
        tx.legalEntity.findUniqueOrThrow({ where: { id: bIds.entity } }),
        tx.site.findUniqueOrThrow({ where: { id: bIds.site } }),
        tx.team.findUniqueOrThrow({ where: { id: bIds.team } }),
      ]),
    );
    expect(intact[0].deletedAt).toBeNull();
    expect(intact[1].name).not.toBe('Taken over');
    expect(intact[2].managerId).toBeNull();
  });
});
