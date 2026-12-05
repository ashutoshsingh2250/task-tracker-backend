import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, problemType } from '../support/org-fixtures.js';
import { createCustomRole, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Policy {
  outsideFencePolicy: string;
  accuracyThresholdM: number;
  duplicatePunchWindowSeconds: number;
  clockSkewLimitMinutes: number;
  impossibleTravelKmh: number;
  regularizationWindowDays: number;
  dayCloseBufferMinutes: number;
  selfieRequired: boolean;
}

const SPEC_DEFAULTS: Policy = {
  outsideFencePolicy: 'FLAG',
  accuracyThresholdM: 100,
  duplicatePunchWindowSeconds: 60,
  clockSkewLimitMinutes: 5,
  impossibleTravelKmh: 250,
  regularizationWindowDays: 7,
  dayCloseBufferMinutes: 180,
  selfieRequired: false,
};

describe('Attendance policy', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: string;
  let hrAdmin: string;
  let siteAdminX: string;
  let siteConfigurerX: string;
  let employee: string;

  const tenantPolicy = async (cookie = admin) =>
    bodyOf<{ defaults: Policy; overrides: Partial<Policy>; effective: Policy }>(await apiGet(t.server, '/attendance-policy').set('Cookie', cookie).expect(200));
  const sitePolicy = async (site: string, cookie = admin) =>
    bodyOf<{ siteId: string; tenant: Policy; overrides: Partial<Policy>; effective: Policy }>(
      await apiGet(t.server, `/sites/${site}/attendance-policy`).set('Cookie', cookie).expect(200),
    );

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner, { session: { idleMinutes: 20 } });
    org = await seedOrg(owner, tenant.id);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
    hrAdmin = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
    siteAdminX = (await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id)).cookie;
    const configure = await createCustomRole(owner, tenant.id, ['attendance:configure', 'org:read', 'settings:write']);
    siteConfigurerX = (await seedSignedInUser(owner, t.server, tenant, { roleId: configure }, 'SITE', org.siteX.id)).cookie;
    employee = (await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('starts from the Section 8.3 defaults, with no overrides', async () => {
    const other = await seedTenant(owner);
    const policy = await tenantPolicy((await seedSignedInUser(owner, t.server, other, 'MANAGER')).cookie);
    expect(policy).toEqual({ defaults: SPEC_DEFAULTS, overrides: {}, effective: SPEC_DEFAULTS });
  });

  it('takes the outside-fence policy and accuracy defaults from the environment', async () => {
    const app = await createTestApp({ env: { GEO_OUTSIDE_FENCE_DEFAULT: 'BLOCK', GEO_ACCURACY_THRESHOLD_M: '50' } });
    try {
      const other = await seedTenant(owner);
      const cookie = (await seedSignedInUser(owner, app.server, other, 'TENANT_ADMIN')).cookie;
      const policy = bodyOf<{ defaults: Policy; effective: Policy }>(await apiGet(app.server, '/attendance-policy').set('Cookie', cookie).expect(200));
      expect(policy.defaults).toEqual({ ...SPEC_DEFAULTS, outsideFencePolicy: 'BLOCK', accuracyThresholdM: 50 });
      expect(policy.effective).toEqual(policy.defaults);
    } finally {
      await app.close();
    }
  });

  it('lets a Tenant Admin set and remove tenant overrides, keeps the other settings, and audits the change', async () => {
    const set = bodyOf<{ overrides: Partial<Policy>; effective: Policy }>(
      await apiPatch(t.server, '/attendance-policy').set('Cookie', admin).send({ accuracyThresholdM: 80, regularizationWindowDays: 14 }).expect(200),
    );
    expect(set.overrides).toEqual({ accuracyThresholdM: 80, regularizationWindowDays: 14 });
    expect(set.effective).toEqual({ ...SPEC_DEFAULTS, accuracyThresholdM: 80, regularizationWindowDays: 14 });

    const cleared = bodyOf<{ overrides: Partial<Policy> }>(
      await apiPatch(t.server, '/attendance-policy').set('Cookie', admin).send({ regularizationWindowDays: null }).expect(200),
    );
    expect(cleared.overrides).toEqual({ accuracyThresholdM: 80 });
    expect((await tenantPolicy()).effective.regularizationWindowDays).toBe(7);

    const settings = await runInTenant(owner, tenant.id, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenant.id }, select: { settings: true } }));
    expect(settings.settings).toEqual({ session: { idleMinutes: 20 }, attendance: { accuracyThresholdM: 80 } });

    const audits = (await auditActions(owner, tenant.id, tenant.id)).filter((a) => a.action === 'attendance_policy.updated');
    expect(audits.at(-1)).toMatchObject({
      entityType: 'Tenant',
      before: { overrides: { accuracyThresholdM: 80, regularizationWindowDays: 14 } },
      after: { overrides: { accuracyThresholdM: 80 } },
    });
  });

  it('needs settings:write at tenant scope for the tenant policy', async () => {
    expect(problemOf(await apiPatch(t.server, '/attendance-policy').set('Cookie', hrAdmin).send({ selfieRequired: true }).expect(403)).type).toBe(
      problemType('permission-denied'),
    );
    expect(problemOf(await apiPatch(t.server, '/attendance-policy').set('Cookie', siteConfigurerX).send({ selfieRequired: true }).expect(403)).type).toBe(
      problemType('out-of-scope'),
    );
    await apiGet(t.server, '/attendance-policy').set('Cookie', siteAdminX).expect(200);
    await apiGet(t.server, '/attendance-policy').set('Cookie', employee).expect(403);
  });

  it.each([
    ['accuracyThresholdM', 1001],
    ['accuracyThresholdM', 4],
    ['accuracyThresholdM', 50.5],
    ['accuracyThresholdM', '100'],
    ['duplicatePunchWindowSeconds', 9],
    ['duplicatePunchWindowSeconds', 601],
    ['clockSkewLimitMinutes', 0],
    ['clockSkewLimitMinutes', 61],
    ['impossibleTravelKmh', 49],
    ['impossibleTravelKmh', 1201],
    ['regularizationWindowDays', 0],
    ['regularizationWindowDays', 61],
    ['dayCloseBufferMinutes', -1],
    ['dayCloseBufferMinutes', 721],
    ['outsideFencePolicy', 'flag'],
    ['outsideFencePolicy', 'DENY'],
    ['selfieRequired', 'yes'],
    ['punchRadius', 100],
  ])('rejects the unsafe value %s = %j, for the tenant and for a site, and changes nothing', async (field, value) => {
    const before = await tenantPolicy();
    for (const path of ['/attendance-policy', `/sites/${org.siteY.id}/attendance-policy`]) {
      const response = await apiPatch(t.server, path).set('Cookie', admin).send({ [field]: value }).expect(400);
      expect(problemOf(response).errors?.map((e) => e.field)).toEqual([field]);
    }
    expect(await tenantPolicy()).toEqual(before);
    expect((await sitePolicy(org.siteY.id)).overrides).toEqual({});
  });

  it('accepts the limits themselves', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    const limits = {
      accuracyThresholdM: 1000,
      duplicatePunchWindowSeconds: 10,
      clockSkewLimitMinutes: 60,
      impossibleTravelKmh: 50,
      regularizationWindowDays: 60,
      dayCloseBufferMinutes: 0,
    };
    expect(bodyOf<{ overrides: object }>(await apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).send(limits).expect(200)).overrides).toEqual(limits);
    await apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).send({}).expect(400);
  });

  it('resolves the effective site policy: defaults, then tenant, then site, and null falls back again', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    await apiPatch(t.server, '/attendance-policy').set('Cookie', admin).send({ selfieRequired: true, clockSkewLimitMinutes: 3 }).expect(200);
    try {
      expect((await sitePolicy(site)).effective).toMatchObject({ selfieRequired: true, clockSkewLimitMinutes: 3, accuracyThresholdM: 80 });

      const changed = bodyOf<{ tenant: Policy; overrides: Partial<Policy>; effective: Policy }>(
        await apiPatch(t.server, `/sites/${site}/attendance-policy`)
          .set('Cookie', hrAdmin)
          .send({ selfieRequired: false, outsideFencePolicy: 'BLOCK', accuracyThresholdM: 30 })
          .expect(200),
      );
      expect(changed.overrides).toEqual({ selfieRequired: false, outsideFencePolicy: 'BLOCK', accuracyThresholdM: 30 });
      expect(changed.tenant).toMatchObject({ selfieRequired: true, outsideFencePolicy: 'FLAG', accuracyThresholdM: 80 });
      expect(changed.effective).toEqual({ ...SPEC_DEFAULTS, selfieRequired: false, outsideFencePolicy: 'BLOCK', accuracyThresholdM: 30, clockSkewLimitMinutes: 3 });
      expect(await sitePolicy(site)).toEqual({ siteId: site, ...changed });

      const row = await runInTenant(owner, tenant.id, (tx) =>
        tx.site.findUniqueOrThrow({ where: { id: site }, select: { outsideFencePolicy: true, attendancePolicy: true } }),
      );
      expect(row).toEqual({ outsideFencePolicy: 'BLOCK', attendancePolicy: { selfieRequired: false, accuracyThresholdM: 30 } });

      const reset = bodyOf<{ overrides: Partial<Policy>; effective: Policy }>(
        await apiPatch(t.server, `/sites/${site}/attendance-policy`)
          .set('Cookie', hrAdmin)
          .send({ selfieRequired: null, outsideFencePolicy: null, accuracyThresholdM: null })
          .expect(200),
      );
      expect(reset.overrides).toEqual({});
      expect(reset.effective).toMatchObject({ selfieRequired: true, outsideFencePolicy: 'FLAG', accuracyThresholdM: 80 });
      const cleared = await runInTenant(owner, tenant.id, (tx) =>
        tx.site.findUniqueOrThrow({ where: { id: site }, select: { outsideFencePolicy: true, attendancePolicy: true } }),
      );
      expect(cleared).toEqual({ outsideFencePolicy: null, attendancePolicy: null });

      const audits = (await auditActions(owner, tenant.id, site)).filter((a) => a.action === 'site.attendance_policy_updated');
      expect(audits.map((a) => [a.before, a.after])).toEqual([
        [{ overrides: {} }, { overrides: { selfieRequired: false, outsideFencePolicy: 'BLOCK', accuracyThresholdM: 30 } }],
        [{ overrides: { outsideFencePolicy: 'BLOCK', selfieRequired: false, accuracyThresholdM: 30 } }, { overrides: {} }],
      ]);
    } finally {
      await apiPatch(t.server, '/attendance-policy').set('Cookie', admin).send({ selfieRequired: null, clockSkewLimitMinutes: null }).expect(200);
    }
  });

  it('ignores stored values outside the safe range, and the site JSON never sets the outside-fence policy', async () => {
    const other = await seedTenant(owner, { attendance: { accuracyThresholdM: 5000, selfieRequired: 'yes', clockSkewLimitMinutes: 2 } });
    const cookie = (await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN')).cookie;
    const site = await createUnit(t.server, cookie, 'sites', {});
    await runInTenant(owner, other.id, (tx) =>
      tx.site.update({ where: { id: site }, data: { attendancePolicy: { outsideFencePolicy: 'BLOCK', regularizationWindowDays: 500, impossibleTravelKmh: 300 } } }),
    );
    expect((await tenantPolicy(cookie)).overrides).toEqual({ clockSkewLimitMinutes: 2 });
    const policy = await sitePolicy(site, cookie);
    expect(policy.overrides).toEqual({ impossibleTravelKmh: 300 });
    expect(policy.effective).toEqual({ ...SPEC_DEFAULTS, clockSkewLimitMinutes: 2, impossibleTravelKmh: 300 });
  });

  it('needs attendance:configure covering the site for a site override', async () => {
    await apiPatch(t.server, `/sites/${org.siteX.id}/attendance-policy`).set('Cookie', siteConfigurerX).send({ selfieRequired: true }).expect(200);
    expect(
      problemOf(await apiPatch(t.server, `/sites/${org.siteY.id}/attendance-policy`).set('Cookie', siteConfigurerX).send({ selfieRequired: true }).expect(403)).type,
    ).toBe(problemType('out-of-scope'));
    expect(
      problemOf(await apiPatch(t.server, `/sites/${org.siteX.id}/attendance-policy`).set('Cookie', siteAdminX).send({ selfieRequired: false }).expect(403)).type,
    ).toBe(problemType('permission-denied'));

    expect((await sitePolicy(org.siteX.id, siteAdminX)).overrides).toEqual({ selfieRequired: true });
    expect(problemOf(await apiGet(t.server, `/sites/${org.siteY.id}/attendance-policy`).set('Cookie', siteAdminX).expect(403)).type).toBe(problemType('out-of-scope'));
    await apiGet(t.server, `/sites/${org.siteX.id}/attendance-policy`).set('Cookie', employee).expect(403);
    expect((await sitePolicy(org.siteY.id)).overrides).toEqual({});
  });

  it('answers 404 for a deactivated site', async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    await runInTenant(owner, tenant.id, (tx) => tx.site.update({ where: { id: site }, data: { deletedAt: new Date() } }));
    await apiGet(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).expect(404);
    await apiPatch(t.server, `/sites/${site}/attendance-policy`).set('Cookie', admin).send({ selfieRequired: true }).expect(404);
  });
});
