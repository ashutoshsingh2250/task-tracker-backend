import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit, problemType } from '../support/org-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

describe('Site timezone after punches', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let cookie: string;

  const changeTimezone = (site: string, timezone: string) =>
    apiPatch(t.server, `/sites/${site}`).set('Cookie', cookie).send({ timezone });

  async function punch(userId: string, geofenceId: string | null = null): Promise<void> {
    await runInTenant(owner, tenant.id, (tx) =>
      tx.punch.create({
        data: {
          tenantId: tenant.id,
          userId,
          geofenceId,
          type: 'IN',
          lat: '18.520400',
          lng: '73.856700',
          withinGeofence: geofenceId !== null,
          status: 'ACCEPTED',
          source: 'WEB',
        },
      }),
    );
  }

  const placedUser = async (siteId: string | null) => {
    const user = await seedUser(owner, tenant.id);
    await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: user.id }, data: { siteId } }));
    return user.id;
  };

  const timezoneOf = async (site: string) =>
    bodyOf<{ timezone: string }>(await apiGet(t.server, `/sites/${site}`).set('Cookie', cookie).expect(200)).timezone;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    cookie = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('changes the timezone while no punch exists for the site', async () => {
    const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
    await punch(await placedUser(null));
    await changeTimezone(site, 'Asia/Dubai').expect(200);
    expect(await timezoneOf(site)).toBe('Asia/Dubai');
  });

  it('refuses a timezone change once a punch is recorded at one of its geofences, and changes nothing', async () => {
    const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
    const fence = await runInTenant(owner, tenant.id, (tx) =>
      tx.geofence.create({ data: { tenantId: tenant.id, siteId: site, name: 'Gate', centerLat: 18.52, centerLng: 73.85 } }),
    );
    await punch(await placedUser(null), fence.id);

    const response = await changeTimezone(site, 'Asia/Dubai').expect(409);
    expect(problemOf(response)).toMatchObject({
      type: problemType('site-timezone-locked'),
      title: "This site's timezone can no longer change",
      detail: expect.stringContaining('Punches are already recorded at this site') as unknown,
    });
    expect(await timezoneOf(site)).toBe('Asia/Kolkata');
    const audits = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { entityId: site, action: 'site.updated' } }));
    expect(audits).toBe(0);
  });

  it('refuses it when a user placed at a site without geofences has punched', async () => {
    const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
    await punch(await placedUser(site));
    await changeTimezone(site, 'Europe/London').expect(409);
  });

  it('locks it through a geofence made with the geofence API, and keeps it locked after that geofence is deactivated', async () => {
    const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
    const fence = bodyOf<{ id: string }>(
      await apiPost(t.server, `/sites/${site}/geofences`).set('Cookie', cookie).send({ name: 'Gate', center: { lat: 18.5204, lng: 73.8567 } }).expect(201),
    ).id;
    await changeTimezone(site, 'Asia/Dubai').expect(200);
    await changeTimezone(site, 'Asia/Kolkata').expect(200);

    await punch(await placedUser(null), fence);
    await changeTimezone(site, 'Asia/Dubai').expect(409);
    await apiDelete(t.server, `/sites/${site}/geofences/${fence}`).set('Cookie', cookie).expect(204);
    expect(problemOf(await changeTimezone(site, 'Asia/Dubai').expect(409)).type).toBe(problemType('site-timezone-locked'));
    expect(await timezoneOf(site)).toBe('Asia/Kolkata');
  });

  it('still allows other edits, and sending the same timezone, after punches exist', async () => {
    const site = await createUnit(t.server, cookie, 'sites', { timezone: 'Asia/Kolkata' });
    await punch(await placedUser(site));
    await apiPatch(t.server, `/sites/${site}`).set('Cookie', cookie).send({ name: 'Renamed plant', timezone: 'Asia/Kolkata' }).expect(200);
    await apiPatch(t.server, `/sites/${site}`).set('Cookie', cookie).send({ address: 'Gate 3' }).expect(200);
  });
});
