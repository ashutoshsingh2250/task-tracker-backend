import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, listAll, problemType } from '../support/org-fixtures.js';
import { seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Fence {
  id: string;
  siteId: string;
  name: string;
  center: { lat: number; lng: number };
  radiusM: number;
  active: boolean;
}

describe('Geofences', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: string;
  let siteAdminX: string;
  let hrAdmin: string;
  let manager: string;

  const fences = (site: string) => `/sites/${site}/geofences`;
  const setSitePolicy = (site: string, outsideFencePolicy: string | null) =>
    apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).send({ outsideFencePolicy }).expect(200);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
    siteAdminX = (await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id)).cookie;
    hrAdmin = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
    manager = (await seedSignedInUser(owner, t.server, tenant, 'MANAGER')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('creates, reads, updates, and deactivates a geofence, auditing each change with before and after', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const created = bodyOf<Fence>(
      await apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: ' Main gate ', center: { lat: 18.52043219, lng: 73.85674449 } }).expect(201),
    );
    expect(created).toMatchObject({ siteId: site, name: 'Main gate', center: { lat: 18.520432, lng: 73.856744 }, radiusM: 100, active: true });

    expect(bodyOf<Fence>(await apiGet(t.server, `${fences(site)}/${created.id}`).set('Cookie', manager).expect(200)).name).toBe('Main gate');
    const updated = bodyOf<Fence>(
      await apiPatch(t.server, `${fences(site)}/${created.id}`).set('Cookie', admin).send({ radiusM: 250, center: { lat: -33.8688, lng: 151.2093 } }).expect(200),
    );
    expect(updated).toMatchObject({ radiusM: 250, center: { lat: -33.8688, lng: 151.2093 } });
    await apiDelete(t.server, `${fences(site)}/${created.id}`).set('Cookie', admin).expect(204);

    const row = await runInTenant(owner, tenant.id, (tx) => tx.geofence.findUniqueOrThrow({ where: { id: created.id } }));
    expect(row.active).toBe(false);
    const audits = await auditActions(owner, tenant.id, created.id);
    expect(audits.map((a) => a.action)).toEqual(['geofence.created', 'geofence.updated', 'geofence.deactivated']);
    expect(audits[1].before).toMatchObject({ radiusM: 100, center: { lat: 18.520432, lng: 73.856744 } });
    expect(audits[1].after).toMatchObject({ radiusM: 250, center: { lat: -33.8688, lng: 151.2093 } });
    expect(audits[2].before).toMatchObject({ active: true });
    expect(audits[2].after).toMatchObject({ active: false });
    expect(audits[0].after).not.toHaveProperty('createdAt');
  });

  it('filters by active, and keeps a deactivated geofence readable but not editable', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const kept = await createGeofenceViaApi(t.server, admin, site);
    const gone = await createGeofenceViaApi(t.server, admin, site);
    await apiDelete(t.server, `${fences(site)}/${gone}`).set('Cookie', admin).expect(204);

    const ids = async (query: string) => (await listAll<Fence>(t.server, admin, `${fences(site)}${query}`)).map((f) => f.id).sort();
    expect(await ids('')).toEqual([kept, gone].sort());
    expect(await ids('?active=true')).toEqual([kept]);
    expect(await ids('?active=false')).toEqual([gone]);
    await apiGet(t.server, `${fences(site)}/${gone}`).set('Cookie', admin).expect(200);

    const inactive = problemType('geofence-inactive');
    expect(problemOf(await apiPatch(t.server, `${fences(site)}/${gone}`).set('Cookie', admin).send({ name: 'Back' }).expect(409)).type).toBe(inactive);
    expect(problemOf(await apiDelete(t.server, `${fences(site)}/${gone}`).set('Cookie', admin).expect(409)).type).toBe(inactive);
  });

  it('answers 404 for a geofence addressed through another site', async () => {
    const fence = await createGeofenceViaApi(t.server, admin, org.siteX.id);
    await apiGet(t.server, `${fences(org.siteY.id)}/${fence}`).set('Cookie', admin).expect(404);
    await apiPatch(t.server, `${fences(org.siteY.id)}/${fence}`).set('Cookie', admin).send({ name: 'Moved' }).expect(404);
    await apiDelete(t.server, `${fences(org.siteY.id)}/${fence}`).set('Cookie', admin).expect(404);
  });

  it('checks coordinate ranges, the radius limits, and the name', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const fieldsOf = async (body: Record<string, unknown>) =>
      problemOf(await apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: 'Gate', center: { lat: 10, lng: 10 }, ...body }).expect(400)).errors?.map(
        (e) => e.field,
      );

    expect(await fieldsOf({ center: { lat: 90.000001, lng: 0 } })).toEqual(['center.lat']);
    expect(await fieldsOf({ center: { lat: -91, lng: 0 } })).toEqual(['center.lat']);
    expect(await fieldsOf({ center: { lat: 0, lng: 180.5 } })).toEqual(['center.lng']);
    expect(await fieldsOf({ center: { lat: 0, lng: -181 } })).toEqual(['center.lng']);
    expect(await fieldsOf({ center: { lat: '12.9', lng: 77.5 } })).toEqual(['center.lat']);
    expect(await fieldsOf({ center: undefined })).toEqual(['center']);
    expect(await fieldsOf({ radiusM: 19 })).toEqual(['radiusM']);
    expect(await fieldsOf({ radiusM: 5001 })).toEqual(['radiusM']);
    expect(await fieldsOf({ radiusM: 100.5 })).toEqual(['radiusM']);
    expect(await fieldsOf({ name: '   ' })).toEqual(['name']);
    expect(await fieldsOf({ siteId: site })).toEqual(['siteId']);

    await apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: 'North pole', center: { lat: 90, lng: -180 }, radiusM: 20 }).expect(201);
    await apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: 'Antimeridian', center: { lat: -90, lng: 180 }, radiusM: 5000 }).expect(201);
    await apiPatch(t.server, `${fences(site)}/${await createGeofenceViaApi(t.server, admin, site)}`).set('Cookie', admin).send({}).expect(400);
  });

  it('allows at most 20 active geofences per site, also when two creates race for the last place', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    for (let i = 0; i < 19; i += 1) {
      await createGeofenceViaApi(t.server, admin, site);
    }
    const raced = await Promise.all([0, 1].map(() => apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: 'Race', center: { lat: 1, lng: 1 } })));
    expect(raced.map((r) => r.status).sort()).toEqual([201, 409]);
    const refused = raced.find((r) => r.status === 409)!;
    expect(problemOf(refused)).toMatchObject({ type: problemType('geofence-limit-reached'), limit: 20 });

    const first = (await listAll<Fence>(t.server, admin, `${fences(site)}?active=true`))[0];
    await apiDelete(t.server, `${fences(site)}/${first.id}`).set('Cookie', admin).expect(204);
    await createGeofenceViaApi(t.server, admin, site);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.geofence.count({ where: { siteId: site, active: true } }))).toBe(20);
  });

  it("lets a Site Admin change geofences at their own site only, and HR Admin not at all", async () => {
    const own = await createGeofenceViaApi(t.server, siteAdminX, org.siteX.id);
    await apiPatch(t.server, `${fences(org.siteX.id)}/${own}`).set('Cookie', siteAdminX).send({ name: 'Renamed' }).expect(200);
    await apiGet(t.server, fences(org.siteX.id)).set('Cookie', siteAdminX).expect(200);

    const other = await createGeofenceViaApi(t.server, admin, org.siteY.id);
    const outOfScope = problemType('out-of-scope');
    expect(problemOf(await apiPost(t.server, fences(org.siteY.id)).set('Cookie', siteAdminX).send({ name: 'Gate', center: { lat: 1, lng: 1 } }).expect(403)).type).toBe(outOfScope);
    expect(problemOf(await apiPatch(t.server, `${fences(org.siteY.id)}/${other}`).set('Cookie', siteAdminX).send({ name: 'Mine' }).expect(403)).type).toBe(outOfScope);
    expect(problemOf(await apiDelete(t.server, `${fences(org.siteY.id)}/${other}`).set('Cookie', siteAdminX).expect(403)).type).toBe(outOfScope);
    expect(problemOf(await apiGet(t.server, fences(org.siteY.id)).set('Cookie', siteAdminX).expect(403)).type).toBe(outOfScope);
    expect(problemOf(await apiGet(t.server, `${fences(org.siteY.id)}/${other}`).set('Cookie', siteAdminX).expect(403)).type).toBe(outOfScope);

    const denied = problemType('permission-denied');
    expect(problemOf(await apiPost(t.server, fences(org.siteX.id)).set('Cookie', hrAdmin).send({ name: 'Gate', center: { lat: 1, lng: 1 } }).expect(403)).type).toBe(denied);
    await apiGet(t.server, fences(org.siteY.id)).set('Cookie', hrAdmin).expect(200);

    const row = await runInTenant(owner, tenant.id, (tx) => tx.geofence.findUniqueOrThrow({ where: { id: other } }));
    expect([row.name.startsWith('Gate'), row.active]).toEqual([true, true]);
  });

  it("refuses to deactivate a site's last active geofence while the site's policy is BLOCK", async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const first = await createGeofenceViaApi(t.server, admin, site);
    const second = await createGeofenceViaApi(t.server, admin, site);
    await setSitePolicy(site, 'BLOCK');

    await apiDelete(t.server, `${fences(site)}/${first}`).set('Cookie', admin).expect(204);
    const refused = await apiDelete(t.server, `${fences(site)}/${second}`).set('Cookie', admin).expect(409);
    expect(problemOf(refused)).toMatchObject({ type: problemType('last-geofence-required'), title: "This is the site's last active geofence" });
    expect(await runInTenant(owner, tenant.id, (tx) => tx.geofence.count({ where: { siteId: site, active: true } }))).toBe(1);

    await setSitePolicy(site, 'FLAG');
    await apiDelete(t.server, `${fences(site)}/${second}`).set('Cookie', admin).expect(204);
  });

  it('applies the last-geofence rule through the tenant policy too, unless the site overrides it', async () => {
    const other = await seedTenant(owner);
    const otherAdmin = (await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN')).cookie;
    await apiPatch(t.server, '/attendance-policy').set('Cookie', otherAdmin).send({ outsideFencePolicy: 'BLOCK' }).expect(200);
    const site = await createUnit(t.server, otherAdmin, 'sites', {});
    const only = await createGeofenceViaApi(t.server, otherAdmin, site);

    await apiDelete(t.server, `${fences(site)}/${only}`).set('Cookie', otherAdmin).expect(409);
    await apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', otherAdmin).send({ outsideFencePolicy: 'ALLOW' }).expect(200);
    await apiDelete(t.server, `${fences(site)}/${only}`).set('Cookie', otherAdmin).expect(204);
  });

  it('blocks site deactivation while an active geofence exists, but not for deactivated ones', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const fence = await createGeofenceViaApi(t.server, admin, site);
    const refused = await apiDelete(t.server, `/sites/${site}`).set('Cookie', admin).expect(409);
    expect(problemOf(refused)).toMatchObject({ type: problemType('org-unit-in-use'), blockers: [{ kind: 'geofences', count: 1 }] });
    await apiDelete(t.server, `${fences(site)}/${fence}`).set('Cookie', admin).expect(204);
    await apiDelete(t.server, `/sites/${site}`).set('Cookie', admin).expect(204);
    await apiGet(t.server, fences(site)).set('Cookie', admin).expect(404);
    await apiPost(t.server, fences(site)).set('Cookie', admin).send({ name: 'Late', center: { lat: 1, lng: 1 } }).expect(404);
  });
});
