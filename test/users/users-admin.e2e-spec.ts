import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { INVITATION_TTL_DAYS } from '../../src/users/invitation/invitation.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser } from '../support/auth-fixtures.js';
import { listAll, problemType } from '../support/org-fixtures.js';
import { placeUser, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';
import { createUserViaApi, newUserBody, roleAssignmentsOf, userRow } from '../support/user-fixtures.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;
type Org = Awaited<ReturnType<typeof seedOrg>>;
type View = Record<string, unknown> & { id: string; view: 'limited' | 'full' };

const LIMITED_KEYS = ['employeeCode', 'id', 'name', 'site', 'status', 'team', 'view'];

describe('User admin', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Org;
  let admin: Signed;
  let hr: Signed;
  let siteAdmin: Signed;
  let manager: Signed;

  const expectProblem = (response: { status: number; body: unknown }, status: number, code: string) => {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect((response.body as { type: string }).type).toBe(problemType(code));
  };
  const fieldErrors = (response: Parameters<typeof problemOf>[0]) => {
    expect(response.status, JSON.stringify(response.body)).toBe(400);
    return (problemOf(response).errors ?? []).map((error) => error.field);
  };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    hr = await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN');
    siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
    manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  describe('create', () => {
    it('creates an INVITED user with the Employee role at self scope, queues an invitation, and audits without personal data', async () => {
      const body = newUserBody({
        email: '  Mixed.Case-Person@Example.TEST ',
        employeeCode: `EMP-${randomUUID().slice(0, 6)}`,
        phone: '+91 98765 43210',
        siteId: org.siteX.id,
        departmentId: org.department.id,
        teamId: org.teamA.id,
      });
      const response = await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(body).expect(201);
      const user = bodyOf<View & { email: string; phone: string; status: string; invitationExpiresAt: string }>(response);

      expect(user).toMatchObject({
        view: 'full',
        email: 'mixed.case-person@example.test',
        phone: '+919876543210',
        status: 'INVITED',
        site: { id: org.siteX.id },
        team: { id: org.teamA.id },
        department: { id: org.department.id },
        hasPassword: false,
      });
      expect(new Date(user.invitationExpiresAt).getTime()).toBe(t.clock.now().getTime() + INVITATION_TTL_DAYS * 86_400_000);

      expect(await roleAssignmentsOf(owner, tenant.id, user.id)).toEqual([{ scope: 'SELF', scopeId: null, role: { systemKey: 'EMPLOYEE' } }]);
      expect(t.invitations.to(user.email)).toHaveLength(1);
      expect(t.invitations.to(user.email)[0].message).toMatchObject({ signInUrl: `http://app.test/t/${tenant.slug}/login` });
      expect(t.invitationJobs.filter((job) => job.userId === user.id)).toEqual([{ tenantId: tenant.id, userId: user.id }]);

      const audits = await auditActions(owner, tenant.id, user.id);
      expect(audits.map((a) => a.action)).toEqual(['user.created']);
      expect(audits[0].after).toMatchObject({ name: '[redacted]', email: '[redacted]', phone: '[redacted]', status: 'INVITED' });
      expect(audits[0].after).toHaveProperty('defaultRole');
      const text = auditText(audits);
      expect(text).not.toContain('mixed.case-person');
      expect(text).not.toContain(body.name);
      expect(text).not.toContain('9876543210');
    });

    it('treats email as case-insensitive and unique in the tenant, and employee code and phone as unique', async () => {
      const first = await createUserViaApi(t.server, admin.cookie, { employeeCode: `CODE-${randomUUID().slice(0, 6)}`, phone: '+14155550101' });
      const row = await userRow(owner, tenant.id, first.id);

      expectProblem(await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody({ email: first.email.toUpperCase() })), 409, 'email-taken');
      expectProblem(
        await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody({ employeeCode: row.employeeCode })),
        409,
        'employee-code-taken',
      );
      expectProblem(await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody({ phone: '+1 415 555 0101' })), 409, 'phone-taken');
    });

    it('rejects invalid email, phone, name, and employee code with field errors', async () => {
      const post = (overrides: Record<string, unknown>) => apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody(overrides));
      expect(fieldErrors(await post({ email: 'not-an-email' }))).toEqual(['email']);
      for (const phone of ['9876543210', '+0123456789', '+12', '+1234567890123456', '+91-98765-4321x']) {
        expect(fieldErrors(await post({ phone })), phone).toEqual(['phone']);
      }
      expect(fieldErrors(await post({ name: '   ' }))).toEqual(['name']);
      expect(fieldErrors(await post({ name: 'x'.repeat(201) }))).toEqual(['name']);
      expect(fieldErrors(await post({ name: 'Bad\u0007name' }))).toEqual(['name']);
      expect(fieldErrors(await post({ employeeCode: '=1+1' }))).toEqual(['employeeCode']);
      expect(fieldErrors(await post({ timezone: 'Mars/Olympus' }))).toEqual(['timezone']);

      await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody({ name: 'x'.repeat(200) })).expect(201);
    });

    it('rejects fields the endpoint does not take, such as status or a role', async () => {
      for (const extra of [{ status: 'ACTIVE' }, { roleId: randomUUID() }, { tenantId: randomUUID() }, { passwordHash: 'x' }]) {
        const response = await apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody(extra));
        expect(response.status, JSON.stringify(extra)).toBe(400);
      }
    });

    it('requires a live site, department, team, and an active manager in the tenant', async () => {
      const dead = await runInTenant(owner, tenant.id, async (tx) => {
        const site = await tx.site.create({ data: { tenantId: tenant.id, name: `Closed ${randomUUID().slice(0, 6)}`, timezone: 'UTC', legalEntityId: org.legalEntity.id, deletedAt: new Date() } });
        const team = await tx.team.create({ data: { tenantId: tenant.id, name: `Closed ${randomUUID().slice(0, 6)}`, deletedAt: new Date() } });
        return { site: site.id, team: team.id };
      });
      const invited = await seedUser(owner, tenant.id, { status: 'INVITED', password: null });
      const deactivated = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      const post = (overrides: Record<string, unknown>) => apiPost(t.server, '/users').set('Cookie', admin.cookie).send(newUserBody(overrides));

      expect(fieldErrors(await post({ siteId: dead.site }))).toEqual(['siteId']);
      expect(fieldErrors(await post({ teamId: dead.team }))).toEqual(['teamId']);
      expect(fieldErrors(await post({ siteId: randomUUID(), departmentId: randomUUID() })).sort()).toEqual(['departmentId', 'siteId']);
      expect(fieldErrors(await post({ managerId: randomUUID() }))).toEqual(['managerId']);
      expect(fieldErrors(await post({ managerId: invited.id }))).toEqual(['managerId']);
      expect(fieldErrors(await post({ managerId: deactivated.id }))).toEqual(['managerId']);
      expect(fieldErrors(await post({ siteId: 'not-a-uuid' }))).toEqual(['siteId']);
    });
  });

  describe('Site Admin scope', () => {
    it('creates users only at their own site', async () => {
      const own = await createUserViaApi(t.server, siteAdmin.cookie, { siteId: org.siteX.id });
      expect((await userRow(owner, tenant.id, own.id)).siteId).toBe(org.siteX.id);

      expectProblem(await apiPost(t.server, '/users').set('Cookie', siteAdmin.cookie).send(newUserBody({ siteId: org.siteY.id })), 403, 'out-of-scope');
      expectProblem(await apiPost(t.server, '/users').set('Cookie', siteAdmin.cookie).send(newUserBody()), 403, 'out-of-scope');
    });

    it('edits only users at their site, and cannot move anyone to another site', async () => {
      const atX = await createUserViaApi(t.server, admin.cookie, { siteId: org.siteX.id });
      const atY = await createUserViaApi(t.server, admin.cookie, { siteId: org.siteY.id });

      await apiPatch(t.server, `/users/${atX.id}`).set('Cookie', siteAdmin.cookie).send({ name: 'Renamed at X' }).expect(200);
      expectProblem(await apiPatch(t.server, `/users/${atY.id}`).set('Cookie', siteAdmin.cookie).send({ name: 'Renamed at Y' }), 403, 'out-of-scope');
      expectProblem(await apiPatch(t.server, `/users/${atX.id}`).set('Cookie', siteAdmin.cookie).send({ siteId: org.siteY.id }), 403, 'out-of-scope');
      expectProblem(await apiPatch(t.server, `/users/${atX.id}`).set('Cookie', siteAdmin.cookie).send({ siteId: null }), 403, 'out-of-scope');
      expect((await userRow(owner, tenant.id, atX.id)).siteId).toBe(org.siteX.id);

      expectProblem(await apiGet(t.server, `/users/${atY.id}`).set('Cookie', siteAdmin.cookie), 403, 'out-of-scope');
      const seen = await listAll<View>(t.server, siteAdmin.cookie, '/users');
      expect(seen.map((u) => u.id)).toContain(atX.id);
      expect(seen.map((u) => u.id)).not.toContain(atY.id);
    });

    it('sees the full profile of users at their site', async () => {
      const atX = await createUserViaApi(t.server, admin.cookie, { siteId: org.siteX.id, phone: '+14155550142' });
      const view = bodyOf<View>(await apiGet(t.server, `/users/${atX.id}`).set('Cookie', siteAdmin.cookie).expect(200));
      expect(view).toMatchObject({ view: 'full', email: atX.email, phone: '+14155550142' });
    });
  });

  describe('read projections', () => {
    let report: { id: string; email: string };

    beforeAll(async () => {
      report = await createUserViaApi(t.server, admin.cookie, {
        siteId: org.siteX.id,
        teamId: org.teamA.id,
        departmentId: org.department.id,
        managerId: manager.user.id,
        phone: '+14155550177',
        employeeCode: `REP-${randomUUID().slice(0, 6)}`,
      });
    });

    it('gives a manager only name, employee code, site, team, and status', async () => {
      const view = bodyOf<View>(await apiGet(t.server, `/users/${report.id}`).set('Cookie', manager.cookie).expect(200));
      expect(Object.keys(view).sort()).toEqual(LIMITED_KEYS);
      expect(view).toMatchObject({ view: 'limited', site: { id: org.siteX.id }, team: { id: org.teamA.id }, status: 'INVITED' });
      expect(JSON.stringify(view)).not.toContain(report.email);
      expect(JSON.stringify(view)).not.toContain('4155550177');

      const listed = await listAll<View>(t.server, manager.cookie, '/users');
      expect(listed.map((u) => u.id)).toEqual([report.id]);
      expect(listed.every((u) => Object.keys(u).sort().join() === LIMITED_KEYS.join())).toBe(true);
    });

    it('gives HR Admin and Tenant Admin the full profile', async () => {
      for (const actor of [hr, admin]) {
        const view = bodyOf<View>(await apiGet(t.server, `/users/${report.id}`).set('Cookie', actor.cookie).expect(200));
        expect(view).toMatchObject({ view: 'full', email: report.email, phone: '+14155550177', mfaEnabled: false, consentVersion: null });
        expect(view).toHaveProperty('manager', { id: manager.user.id, name: manager.user.name });
      }
    });

    it('does not let a manager find reports by email or by the fields the limited view hides', async () => {
      const search = async (query: string) => (await listAll<View>(t.server, manager.cookie, `/users?${query}`)).map((u) => u.id);
      expect(await search(`q=${encodeURIComponent(report.email)}`)).toEqual([]);
      expect(await search(`departmentId=${org.department.id}`)).toEqual([]);
      expect(await search(`managerId=${manager.user.id}`)).toEqual([report.id]);
      expect(await search(`teamId=${org.teamA.id}`)).toEqual([report.id]);

      const hrSearch = await listAll<View>(t.server, hr.cookie, `/users?q=${encodeURIComponent(report.email)}`);
      expect(hrSearch.map((u) => u.id)).toEqual([report.id]);
    });

    it('rejects users:read without a grant, and ids outside scope', async () => {
      const employee = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
      expectProblem(await apiGet(t.server, '/users').set('Cookie', employee.cookie), 403, 'permission-denied');
      expectProblem(await apiGet(t.server, `/users/${admin.user.id}`).set('Cookie', manager.cookie), 403, 'out-of-scope');
      expectProblem(await apiGet(t.server, `/users/${randomUUID()}`).set('Cookie', admin.cookie), 404, 'not-found');
    });
  });

  describe('list', () => {
    it('filters by status and site, and pages with a cursor without repeats', async () => {
      const tag = randomUUID().slice(0, 6);
      const ids: string[] = [];
      for (let i = 0; i < 5; i++) {
        ids.push((await createUserViaApi(t.server, admin.cookie, { name: `Pager ${tag} ${i}`, siteId: org.siteY.id })).id);
      }
      const paged = await listAll<View>(t.server, admin.cookie, `/users?q=${encodeURIComponent(`Pager ${tag}`)}`, 2);
      expect(paged.map((u) => u.id).sort()).toEqual([...ids].sort());
      expect(paged.map((u) => u.name)).toEqual([...paged.map((u) => u.name)].sort((a, b) => String(a).localeCompare(String(b))));

      const atY = await listAll<View>(t.server, admin.cookie, `/users?siteId=${org.siteY.id}&status=INVITED`);
      expect(atY.map((u) => u.id)).toEqual(expect.arrayContaining(ids));
      expect(atY.every((u) => u.status === 'INVITED' && (u.site as { id: string }).id === org.siteY.id)).toBe(true);
      expect(await listAll<View>(t.server, admin.cookie, `/users?siteId=${org.siteY.id}&status=DEACTIVATED`)).toEqual([]);
      await apiGet(t.server, '/users?status=GONE').set('Cookie', admin.cookie).expect(400);
    });
  });

  describe('update', () => {
    it('changes fields, and audits the changed field names without personal values', async () => {
      const user = await createUserViaApi(t.server, admin.cookie);
      const response = await apiPatch(t.server, `/users/${user.id}`)
        .set('Cookie', admin.cookie)
        .send({ name: 'Renamed person', locale: 'hi', teamId: org.teamB.id })
        .expect(200);
      expect(bodyOf<View>(response)).toMatchObject({ name: 'Renamed person', locale: 'hi', team: { id: org.teamB.id } });

      const audit = (await auditActions(owner, tenant.id, user.id)).find((a) => a.action === 'user.updated')!;
      expect(audit.after).toMatchObject({ name: '[redacted]', locale: 'hi', teamId: org.teamB.id, changed: ['name', 'locale', 'teamId'] });
      expect(auditText(audit)).not.toContain('Renamed person');
    });

    it('cannot change status or roles, and an HR Admin cannot change the sign-in email of a Tenant Admin', async () => {
      const user = await createUserViaApi(t.server, admin.cookie);
      for (const extra of [{ status: 'ACTIVE' }, { roleIds: [randomUUID()] }, { passwordHash: 'x' }, { mfaEnabledAt: null }]) {
        expect((await apiPatch(t.server, `/users/${user.id}`).set('Cookie', admin.cookie).send(extra)).status, JSON.stringify(extra)).toBe(400);
      }
      await apiPatch(t.server, `/users/${user.id}`).set('Cookie', admin.cookie).send({}).expect(400);

      expectProblem(
        await apiPatch(t.server, `/users/${admin.user.id}`).set('Cookie', hr.cookie).send({ email: `taken-over-${randomUUID().slice(0, 6)}@example.test` }),
        403,
        'permission-denied',
      );
      await apiPatch(t.server, `/users/${admin.user.id}`).set('Cookie', hr.cookie).send({ employeeCode: `TA-${randomUUID().slice(0, 6)}` }).expect(200);
    });

    it('rejects a manager who is the user, inactive, or below the user in the reporting chain', async () => {
      const top = await seedUser(owner, tenant.id);
      const middle = await seedUser(owner, tenant.id);
      const bottom = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, middle.id, { managerId: top.id });
      await placeUser(owner, tenant.id, bottom.id, { managerId: middle.id });
      const setManager = (userId: string, managerId: string | null) =>
        apiPatch(t.server, `/users/${userId}`).set('Cookie', admin.cookie).send({ managerId });

      expect(fieldErrors(await setManager(top.id, top.id))).toEqual(['managerId']);
      expect(fieldErrors(await setManager(top.id, middle.id))).toEqual(['managerId']);
      expect(fieldErrors(await setManager(top.id, bottom.id))).toEqual(['managerId']);
      const inactive = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      expect(fieldErrors(await setManager(bottom.id, inactive.id))).toEqual(['managerId']);
      expect((await userRow(owner, tenant.id, top.id)).managerId).toBeNull();

      await setManager(bottom.id, top.id).expect(200);
      await setManager(bottom.id, null).expect(200);
    });

    it('lets only one of two crossing manager changes win, so no loop forms', async () => {
      const a = await seedUser(owner, tenant.id);
      const b = await seedUser(owner, tenant.id);
      const responses = await Promise.all([
        apiPatch(t.server, `/users/${a.id}`).set('Cookie', admin.cookie).send({ managerId: b.id }),
        apiPatch(t.server, `/users/${b.id}`).set('Cookie', admin.cookie).send({ managerId: a.id }),
      ]);
      expect(responses.map((r) => r.status).sort()).toEqual([200, 400]);
      const rows = [await userRow(owner, tenant.id, a.id), await userRow(owner, tenant.id, b.id)];
      expect(rows.filter((row) => row.managerId !== null)).toHaveLength(1);
    });

    it('keeps email, employee code, and phone unique on update', async () => {
      const first = await createUserViaApi(t.server, admin.cookie, { phone: '+14155550199' });
      const second = await createUserViaApi(t.server, admin.cookie);
      expectProblem(await apiPatch(t.server, `/users/${second.id}`).set('Cookie', admin.cookie).send({ email: first.email.toUpperCase() }), 409, 'email-taken');
      expectProblem(await apiPatch(t.server, `/users/${second.id}`).set('Cookie', admin.cookie).send({ phone: '+14155550199' }), 409, 'phone-taken');
      await apiPatch(t.server, `/users/${first.id}`).set('Cookie', admin.cookie).send({ email: first.email.toUpperCase() }).expect(200);
    });
  });
});
