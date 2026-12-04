import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { listAll, problemType } from '../support/org-fixtures.js';
import { placeUser, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';
import { createUserViaApi, csvRow, csvText, uploadCsv, userRow } from '../support/user-fixtures.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;

/** Tenant A's administrator against tenant B's users, units, and import plans, on every /users route. */
describe('Users: tenant isolation', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenantA: Awaited<ReturnType<typeof seedTenant>>;
  let tenantB: Awaited<ReturnType<typeof seedTenant>>;
  let orgB: Awaited<ReturnType<typeof seedOrg>>;
  let adminA: Signed;
  let adminB: Signed;
  const b = {} as { active: Awaited<ReturnType<typeof seedUser>>; deactivated: { id: string }; invited: { id: string; email: string } };

  const expectNotFound = (response: { status: number; body: unknown }) => {
    expect(response.status, JSON.stringify(response.body)).toBe(404);
    expect((response.body as { type: string }).type).toBe(problemType('not-found'));
  };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenantA = await seedTenant(owner);
    tenantB = await seedTenant(owner);
    orgB = await seedOrg(owner, tenantB.id);
    adminA = await seedSignedInUser(owner, t.server, tenantA, 'TENANT_ADMIN');
    adminB = await seedSignedInUser(owner, t.server, tenantB, 'TENANT_ADMIN');
    b.active = await seedUser(owner, tenantB.id, { phone: '+14155550160' });
    await placeUser(owner, tenantB.id, b.active.id, { siteId: orgB.siteX.id });
    await runInTenant(owner, tenantB.id, (tx) => tx.user.update({ where: { id: b.active.id }, data: { employeeCode: 'SHARED-001' } }));
    b.deactivated = await seedUser(owner, tenantB.id, { status: 'DEACTIVATED' });
    b.invited = await createUserViaApi(t.server, adminB.cookie);
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  it("does not read, list, or find another tenant's users", async () => {
    for (const id of [b.active.id, b.deactivated.id, b.invited.id]) {
      expectNotFound(await apiGet(t.server, `/users/${id}`).set('Cookie', adminA.cookie));
    }
    const listed = await listAll<{ id: string }>(t.server, adminA.cookie, '/users');
    const searched = await listAll<{ id: string }>(t.server, adminA.cookie, `/users?q=${encodeURIComponent(b.active.email)}`);
    const bySite = await listAll<{ id: string }>(t.server, adminA.cookie, `/users?siteId=${orgB.siteX.id}`);
    const directory = await listAll<{ id: string }>(t.server, adminA.cookie, '/users/directory');
    const bIds = [b.active.id, b.deactivated.id, b.invited.id, adminB.user.id];
    for (const ids of [listed, searched, bySite, directory].map((items) => items.map((item) => item.id))) {
      expect(ids.filter((id) => bIds.includes(id))).toEqual([]);
    }
    expect(searched).toEqual([]);
    expect(bySite).toEqual([]);
  });

  it("does not change another tenant's users", async () => {
    const before = await userRow(owner, tenantB.id, b.active.id);
    expectNotFound(await apiPatch(t.server, `/users/${b.active.id}`).set('Cookie', adminA.cookie).send({ name: 'Crossed over' }));
    expectNotFound(await apiPost(t.server, `/users/${b.active.id}/deactivate`).set('Cookie', adminA.cookie).send({}));
    expectNotFound(await apiPost(t.server, `/users/${b.deactivated.id}/reactivate`).set('Cookie', adminA.cookie).send({}));
    expectNotFound(await apiPost(t.server, `/users/${b.invited.id}/invitation`).set('Cookie', adminA.cookie).send({}));
    expect(await userRow(owner, tenantB.id, b.active.id)).toEqual(before);
    expect((await userRow(owner, tenantB.id, b.deactivated.id)).status).toBe('DEACTIVATED');
    expect(t.invitations.to(b.invited.email)).toHaveLength(1);
  });

  it("does not place users on another tenant's units or managers, or reassign reports to them", async () => {
    const post = (body: Record<string, unknown>) => apiPost(t.server, '/users').set('Cookie', adminA.cookie).send({ email: `x-${randomUUID().slice(0, 6)}@example.test`, name: 'Cross', ...body });
    for (const [field, id] of [
      ['siteId', orgB.siteX.id],
      ['departmentId', orgB.department.id],
      ['teamId', orgB.teamA.id],
      ['managerId', b.active.id],
    ] as const) {
      const response = await post({ [field]: id });
      expect(response.status, field).toBe(400);
    }
    const own = await createUserViaApi(t.server, adminA.cookie);
    expect((await apiPatch(t.server, `/users/${own.id}`).set('Cookie', adminA.cookie).send({ managerId: b.active.id })).status).toBe(400);
    expect((await apiPatch(t.server, `/users/${own.id}`).set('Cookie', adminA.cookie).send({ siteId: orgB.siteY.id })).status).toBe(400);

    const boss = await seedUser(owner, tenantA.id);
    const report = await seedUser(owner, tenantA.id);
    await placeUser(owner, tenantA.id, report.id, { managerId: boss.id });
    const response = await apiPost(t.server, `/users/${boss.id}/deactivate`).set('Cookie', adminA.cookie).send({ reassignReportsTo: b.active.id });
    expect(response.status).toBe(400);
    expect((await userRow(owner, tenantA.id, report.id)).managerId).toBe(boss.id);
  });

  it("lets email, employee code, and phone repeat across tenants", async () => {
    const created = await createUserViaApi(t.server, adminA.cookie, { email: b.active.email, employeeCode: 'SHARED-001', phone: '+14155550160' });
    expect((await userRow(owner, tenantA.id, created.id)).email).toBe(b.active.email);
  });

  it("does not resolve another tenant's units or managers in an import, or apply its plans", async () => {
    const checked = bodyOf<{ planId: string | null; errors: { row: number; column: string }[] }>(
      await uploadCsv(
        t.server,
        '/users/import/dry-run',
        adminA.cookie,
        csvText([
          csvRow({ email: `i-${randomUUID().slice(0, 6)}@example.test`, name: 'By name', site: orgB.siteX.name }),
          csvRow({ email: `i-${randomUUID().slice(0, 6)}@example.test`, name: 'By id', team: orgB.teamA.id }),
          csvRow({ email: `i-${randomUUID().slice(0, 6)}@example.test`, name: 'By manager', manager: b.active.email }),
          csvRow({ email: `i-${randomUUID().slice(0, 6)}@example.test`, name: 'By manager name', manager: b.active.name }),
        ]),
      ).expect(200),
    );
    expect(checked.planId).toBeNull();
    expect(checked.errors.map((e) => [e.row, e.column])).toEqual([
      [2, 'site'],
      [3, 'team'],
      [4, 'manager'],
      [5, 'manager'],
    ]);

    const fileB = csvText([csvRow({ email: `j-${randomUUID().slice(0, 6)}@example.test`, name: 'Tenant B row' })]);
    const planB = bodyOf<{ planId: string }>(await uploadCsv(t.server, '/users/import/dry-run', adminB.cookie, fileB).expect(200)).planId;
    const crossed = await uploadCsv(t.server, '/users/import/apply', adminA.cookie, fileB, { planId: planB });
    expectNotFound(crossed);
    const plan = await runInTenant(owner, tenantB.id, (tx) => tx.userImport.findUniqueOrThrow({ where: { id: planB } }));
    expect(plan.status).toBe('VALIDATED');
  });

  it("keeps self-service to the caller's own account and tenant", async () => {
    const me = await seedSignedInUser(owner, t.server, tenantA);
    const context = bodyOf(await apiGet(t.server, '/users/me/context').set('Cookie', me.cookie).expect(200));
    expect(context).toEqual({ site: null, team: null, managerName: null, geofences: [] });
    await apiPatch(t.server, '/users/me').set('Cookie', me.cookie).send({ name: 'Only me' }).expect(200);
    expect((await userRow(owner, tenantB.id, b.active.id)).name).not.toBe('Only me');
    expect((await apiPatch(t.server, '/users/me').set('Cookie', me.cookie).send({ id: b.active.id, name: 'Hijack' })).status).toBe(400);
  });
});
