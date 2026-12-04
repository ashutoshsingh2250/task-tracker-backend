import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { daysFromToday } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, listAll, problemType } from '../support/org-fixtures.js';
import { createCustomRole, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Holiday {
  id: string;
  siteId: string | null;
  name: string;
  date: string;
}

describe('Holidays', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: string;
  let siteAdminX: string;
  let configurerX: string;

  const add = (body: Record<string, unknown>, cookie = admin) =>
    apiPost(t.server, '/holidays').set('Cookie', cookie).send({ name: 'Republic Day', ...body });
  const added = async (body: Record<string, unknown>, cookie = admin) => bodyOf<Holiday>(await add(body, cookie).expect(201));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
    siteAdminX = (await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id)).cookie;
    const role = await createCustomRole(owner, tenant.id, ['attendance:configure', 'org:read']);
    configurerX = (await seedSignedInUser(owner, t.server, tenant, { roleId: role }, 'SITE', org.siteX.id)).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('stores plain calendar dates for tenant-wide and site holidays, and audits each change', async () => {
    const holiday = await added({ name: ' Republic Day ', date: '2031-01-26' });
    expect(holiday).toMatchObject({ siteId: null, name: 'Republic Day', date: '2031-01-26' });
    const row = await runInTenant(owner, tenant.id, (tx) => tx.holiday.findUniqueOrThrow({ where: { id: holiday.id } }));
    expect(row.date.toISOString()).toBe('2031-01-26T00:00:00.000Z');

    const renamed = bodyOf<Holiday>(await apiPatch(t.server, `/holidays/${holiday.id}`).set('Cookie', admin).send({ name: 'Gantantra Diwas', date: '2031-01-27' }).expect(200));
    expect(renamed).toMatchObject({ name: 'Gantantra Diwas', date: '2031-01-27' });
    await apiDelete(t.server, `/holidays/${holiday.id}`).set('Cookie', admin).expect(204);
    await apiGet(t.server, `/holidays/${holiday.id}`).set('Cookie', admin).expect(404);

    const audits = await auditActions(owner, tenant.id, holiday.id);
    expect(audits.map((a) => a.action)).toEqual(['holiday.created', 'holiday.updated', 'holiday.deleted']);
    expect(audits[1]).toMatchObject({ before: { date: '2031-01-26', name: 'Republic Day' }, after: { date: '2031-01-27', name: 'Gantantra Diwas' } });
    expect(audits[2].before).toMatchObject({ date: '2031-01-27' });
  });

  it('allows one holiday per scope and date', async () => {
    await added({ date: '2031-08-15' });
    expect(problemOf(await add({ name: 'Again', date: '2031-08-15' }).expect(409)).type).toBe(problemType('holiday-exists'));
    await added({ date: '2031-08-15', siteId: org.siteX.id });
    await add({ date: '2031-08-15', siteId: org.siteX.id }).expect(409);
    await added({ date: '2031-08-15', siteId: org.siteY.id });

    const moving = await added({ date: '2031-08-16' });
    expect(problemOf(await apiPatch(t.server, `/holidays/${moving.id}`).set('Cookie', admin).send({ date: '2031-08-15' }).expect(409)).type).toBe(
      problemType('holiday-exists'),
    );
    await apiPatch(t.server, `/holidays/${moving.id}`).set('Cookie', admin).send({ date: '2031-08-16', name: 'Same day' }).expect(200);
  });

  it('validates the date, the name, and the site', async () => {
    const fields = async (body: Record<string, unknown>) => problemOf(await add(body).expect(400)).errors?.map((e) => e.field);
    expect(await fields({ date: '2031-02-29' })).toEqual(['date']);
    expect(await fields({ date: '31-01-26' })).toEqual(['date']);
    expect(await fields({ date: '2031-01-26T00:00:00+05:30' })).toEqual(['date']);
    expect(await fields({ date: 20310126 })).toEqual(['date']);
    expect(await fields({ date: '2031-01-26', name: '' })).toEqual(['name']);
    expect(await fields({ date: '2031-01-26', siteId: 'site-x' })).toEqual(['siteId']);
    expect(await fields({ date: '2031-01-26', siteId: org.department.id })).toEqual(['siteId']);
    await apiPatch(t.server, `/holidays/${(await added({ date: '2031-03-01' })).id}`).set('Cookie', admin).send({ siteId: null }).expect(400);
  });

  it('lists by date with filters, and shows a site-scoped reader tenant-wide holidays and their own sites only', async () => {
    const tenantWide = await added({ date: '2032-01-01' });
    const atX = await added({ date: '2032-01-02', siteId: org.siteX.id });
    const atY = await added({ date: '2032-01-03', siteId: org.siteY.id });
    const window = '?from=2032-01-01&to=2032-01-31';

    expect((await listAll<Holiday>(t.server, admin, `/holidays${window}`, 1)).map((h) => h.id)).toEqual([tenantWide.id, atX.id, atY.id]);
    expect((await listAll<Holiday>(t.server, siteAdminX, `/holidays${window}`)).map((h) => h.id)).toEqual([tenantWide.id, atX.id]);
    expect((await listAll<Holiday>(t.server, admin, `/holidays${window}&siteId=${org.siteY.id}`)).map((h) => h.id)).toEqual([tenantWide.id, atY.id]);
    expect((await listAll<Holiday>(t.server, admin, `/holidays${window}&siteId=${org.siteY.id}&siteOnly=true`)).map((h) => h.id)).toEqual([atY.id]);
    expect((await listAll<Holiday>(t.server, admin, '/holidays?from=2032-01-02&to=2032-01-02')).map((h) => h.id)).toEqual([atX.id]);
    await apiGet(t.server, '/holidays?from=2032-02-01&to=2032-01-01').set('Cookie', admin).expect(400);

    await apiGet(t.server, `/holidays/${atX.id}`).set('Cookie', siteAdminX).expect(200);
    await apiGet(t.server, `/holidays/${tenantWide.id}`).set('Cookie', siteAdminX).expect(200);
    expect(problemOf(await apiGet(t.server, `/holidays/${atY.id}`).set('Cookie', siteAdminX).expect(403)).type).toBe(problemType('out-of-scope'));
  });

  it('needs attendance:configure covering the site, or at tenant scope for a tenant-wide holiday', async () => {
    const own = await added({ date: '2033-05-01', siteId: org.siteX.id }, configurerX);
    await apiPatch(t.server, `/holidays/${own.id}`).set('Cookie', configurerX).send({ name: 'May Day' }).expect(200);

    const outOfScope = problemType('out-of-scope');
    expect(problemOf(await add({ date: '2033-05-01', siteId: org.siteY.id }, configurerX).expect(403)).type).toBe(outOfScope);
    expect(problemOf(await add({ date: '2033-05-01' }, configurerX).expect(403)).type).toBe(outOfScope);
    const tenantWide = await added({ date: '2033-05-02' });
    const atY = await added({ date: '2033-05-02', siteId: org.siteY.id });
    for (const id of [tenantWide.id, atY.id]) {
      expect(problemOf(await apiPatch(t.server, `/holidays/${id}`).set('Cookie', configurerX).send({ name: 'Mine' }).expect(403)).type).toBe(outOfScope);
      expect(problemOf(await apiDelete(t.server, `/holidays/${id}`).set('Cookie', configurerX).expect(403)).type).toBe(outOfScope);
    }
    expect(problemOf(await add({ date: '2033-05-03', siteId: org.siteX.id }, siteAdminX).expect(403)).type).toBe(problemType('permission-denied'));
    await apiDelete(t.server, `/holidays/${own.id}`).set('Cookie', configurerX).expect(204);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.holiday.count({ where: { id: { in: [tenantWide.id, atY.id] } } }))).toBe(2);
  });

  it("blocks site deactivation while the site has an upcoming holiday, and not a past one", async () => {
    const site = await createUnit(t.server, admin, 'sites', {});
    await added({ date: daysFromToday(-5), siteId: site });
    const upcoming = await added({ date: daysFromToday(10), siteId: site });
    const refused = await apiDelete(t.server, `/sites/${site}`).set('Cookie', admin).expect(409);
    expect(problemOf(refused)).toMatchObject({ type: problemType('org-unit-in-use'), blockers: [{ kind: 'holidays', count: 1 }] });
    await apiDelete(t.server, `/holidays/${upcoming.id}`).set('Cookie', admin).expect(204);
    await apiDelete(t.server, `/sites/${site}`).set('Cookie', admin).expect(204);
    expect(problemOf(await add({ date: daysFromToday(20), siteId: site }).expect(400)).errors?.map((e) => e.field)).toEqual(['siteId']);
  });
});
