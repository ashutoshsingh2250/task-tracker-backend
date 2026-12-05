import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { INVITATION_TTL_DAYS } from '../../src/users/invitation/invitation.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant, seedUser, TEST_PASSWORD } from '../support/auth-fixtures.js';
import { problemType } from '../support/org-fixtures.js';
import { createCustomRole, placeUser, seedOrg, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';
import { createUserViaApi, userRow } from '../support/user-fixtures.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;

const DAY_MS = 86_400_000;

describe('User lifecycle', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: Signed;

  const expectProblem = (response: { status: number; body: unknown }, status: number, code: string) => {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect((response.body as { type: string }).type).toBe(problemType(code));
  };
  const deactivate = (cookie: string, userId: string, body: Record<string, unknown> = {}) =>
    apiPost(t.server, `/users/${userId}/deactivate`).set('Cookie', cookie).send(body);
  const reactivate = (cookie: string, userId: string) => apiPost(t.server, `/users/${userId}/reactivate`).set('Cookie', cookie).send({});
  const resend = (cookie: string, userId: string) => apiPost(t.server, `/users/${userId}/invitation`).set('Cookie', cookie).send({});
  const requestReset = (email: string, slug = tenant.slug) =>
    apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: slug, identifier: email }).expect(202);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  describe('deactivate', () => {
    it('revokes every session and unused code, and the user can no longer sign in', async () => {
      const target = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
      await apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier: target.user.email, password: TEST_PASSWORD }).expect(200);
      await requestReset(target.user.email);
      await apiGet(t.server, '/auth/session').set('Cookie', target.cookie).expect(200);

      const response = await deactivate(admin.cookie, target.user.id).expect(200);
      expect(bodyOf<{ status: string }>(response).status).toBe('DEACTIVATED');

      await apiGet(t.server, '/auth/session').set('Cookie', target.cookie).expect(401);
      const { sessions, otps } = await runInTenant(owner, tenant.id, async (tx) => ({
        sessions: await tx.session.findMany({ where: { userId: target.user.id } }),
        otps: await tx.otpCode.findMany({ where: { userId: target.user.id } }),
      }));
      expect(sessions.length).toBe(2);
      expect(sessions.every((s) => s.revokedAt !== null)).toBe(true);
      expect(otps.length).toBeGreaterThan(0);
      expect(otps.every((o) => o.consumedAt !== null)).toBe(true);
      await apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier: target.user.email, password: TEST_PASSWORD }).expect(401);

      const audit = (await auditActions(owner, tenant.id, target.user.id)).find((a) => a.action === 'user.deactivated')!;
      expect(audit.before).toMatchObject({ status: 'ACTIVE', email: '[redacted]' });
      expect(audit.after).toMatchObject({ status: 'DEACTIVATED', sessionsRevoked: 2 });

      expectProblem(await deactivate(admin.cookie, target.user.id), 409, 'user-not-active');
    });

    it('refuses to deactivate oneself', async () => {
      expectProblem(await deactivate(admin.cookie, admin.user.id), 409, 'cannot-deactivate-self');
    });

    it('refuses to deactivate the last active Tenant Admin', async () => {
      const solo = await seedTenant(owner);
      const onlyAdmin = await seedSignedInUser(owner, t.server, solo, 'TENANT_ADMIN');
      const roleId = await createCustomRole(owner, solo.id, ['users:read', 'users:write', 'roles:manage', 'settings:write', 'billing:manage', 'audit:read']);
      const operator = await seedSignedInUser(owner, t.server, solo, { roleId });

      expectProblem(await deactivate(operator.cookie, onlyAdmin.user.id), 409, 'last-tenant-admin');
      expect((await userRow(owner, solo.id, onlyAdmin.user.id)).status).toBe('ACTIVE');
    });

    it('lets only one of two Tenant Admins deactivating each other succeed', async () => {
      const pair = await seedTenant(owner);
      const first = await seedSignedInUser(owner, t.server, pair, 'TENANT_ADMIN');
      const second = await seedSignedInUser(owner, t.server, pair, 'TENANT_ADMIN');

      const responses = await Promise.all([deactivate(first.cookie, second.user.id), deactivate(second.cookie, first.user.id)]);
      const statuses = responses.map((r) => r.status);
      expect(statuses.filter((s) => s === 200)).toHaveLength(1);
      const loser = responses.find((r) => r.status !== 200)!;
      expect([401, 409]).toContain(loser.status);
      if (loser.status === 409) {
        expect((loser.body as { type: string }).type).toBe(problemType('last-tenant-admin'));
      }
      const active = await runInTenant(owner, pair.id, (tx) =>
        tx.user.count({ where: { status: 'ACTIVE', roleAssignments: { some: { role: { systemKey: 'TENANT_ADMIN' }, scope: 'TENANT' } } } }),
      );
      expect(active).toBe(1);
    });

    it('does not let an HR Admin deactivate a Tenant Admin', async () => {
      const hr = await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN');
      const otherAdmin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
      expectProblem(await deactivate(hr.cookie, otherAdmin.user.id), 403, 'permission-denied');
    });

    it('blocks a manager with active or invited reports unless reassignReportsTo names a valid active user', async () => {
      const boss = await seedUser(owner, tenant.id);
      const active = await seedUser(owner, tenant.id);
      const invited = await seedUser(owner, tenant.id, { status: 'INVITED', password: null });
      const gone = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      const deep = await seedUser(owner, tenant.id);
      for (const report of [active, invited, gone]) {
        await placeUser(owner, tenant.id, report.id, { managerId: boss.id });
      }
      await placeUser(owner, tenant.id, deep.id, { managerId: active.id });

      const blocked = await deactivate(admin.cookie, boss.id);
      expectProblem(blocked, 409, 'user-has-reports');
      expect(blocked.body).toMatchObject({ reportCount: 2 });

      const inactiveTarget = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      const invitedTarget = await seedUser(owner, tenant.id, { status: 'INVITED', password: null });
      for (const target of [boss.id, active.id, deep.id, inactiveTarget.id, invitedTarget.id, randomUUID()]) {
        const response = await deactivate(admin.cookie, boss.id, { reassignReportsTo: target });
        expect(response.status, target).toBe(400);
      }
      expect((await userRow(owner, tenant.id, boss.id)).status).toBe('ACTIVE');

      const newBoss = await seedUser(owner, tenant.id);
      const response = await deactivate(admin.cookie, boss.id, { reassignReportsTo: newBoss.id }).expect(200);
      expect(bodyOf<{ status: string }>(response).status).toBe('DEACTIVATED');
      expect((await userRow(owner, tenant.id, active.id)).managerId).toBe(newBoss.id);
      expect((await userRow(owner, tenant.id, invited.id)).managerId).toBe(newBoss.id);
      expect((await userRow(owner, tenant.id, gone.id)).managerId).toBe(boss.id);
      expect((await userRow(owner, tenant.id, deep.id)).managerId).toBe(active.id);
      const reassigned = (await auditActions(owner, tenant.id, active.id)).find((a) => a.action === 'user.manager_reassigned')!;
      expect(reassigned.after).toMatchObject({ managerId: newBoss.id });
    });

    describe('team managers', () => {
      const team = (name: string, managerId: string, deletedAt: Date | null = null) =>
        runInTenant(owner, tenant.id, (tx) => tx.team.create({ data: { tenantId: tenant.id, name: `${name} ${randomUUID().slice(0, 6)}`, managerId, deletedAt } }));
      const teamManager = async (teamId: string) =>
        (await runInTenant(owner, tenant.id, (tx) => tx.team.findUniqueOrThrow({ where: { id: teamId } }))).managerId;

      it('blocks deactivating the manager of a live team, listing the teams, unless reassignTeamsTo names an active user', async () => {
        const lead = await seedUser(owner, tenant.id);
        const alpha = await team('Alpha', lead.id);
        const beta = await team('Beta', lead.id);
        const closed = await team('Closed', lead.id, new Date());

        const blocked = await deactivate(admin.cookie, lead.id);
        expectProblem(blocked, 409, 'user-manages-teams');
        expect((blocked.body as { teams: unknown[] }).teams).toEqual(
          [alpha, beta].map((tm) => ({ id: tm.id, name: tm.name })).sort((a, b) => a.name.localeCompare(b.name)),
        );

        const otherTenant = await seedTenant(owner);
        const elsewhere = await seedUser(owner, otherTenant.id);
        const invitedTarget = await seedUser(owner, tenant.id, { status: 'INVITED', password: null });
        const goneTarget = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
        for (const target of [lead.id, invitedTarget.id, goneTarget.id, elsewhere.id, randomUUID()]) {
          const response = await deactivate(admin.cookie, lead.id, { reassignTeamsTo: target });
          expect(response.status, target).toBe(400);
          expect(problemOf(response).errors?.map((e) => e.field)).toEqual(['reassignTeamsTo']);
        }
        expect(await teamManager(alpha.id)).toBe(lead.id);

        const successor = await seedUser(owner, tenant.id);
        await deactivate(admin.cookie, lead.id, { reassignTeamsTo: successor.id }).expect(200);
        expect(await teamManager(alpha.id)).toBe(successor.id);
        expect(await teamManager(beta.id)).toBe(successor.id);
        expect(await teamManager(closed.id)).toBe(lead.id);
        const audit = (await auditActions(owner, tenant.id, alpha.id)).find((a) => a.action === 'team.manager_reassigned')!;
        expect(audit).toMatchObject({ entityType: 'Team', before: { managerId: lead.id }, after: { managerId: successor.id, reason: 'manager_deactivated' } });
        const deactivated = (await auditActions(owner, tenant.id, lead.id)).find((a) => a.action === 'user.deactivated')!;
        expect(deactivated.after).toMatchObject({ teamsReassigned: 2, teamsReassignedTo: successor.id });
      });

      it('needs both reassignments when the user has reports and teams, and applies them together', async () => {
        const lead = await seedUser(owner, tenant.id);
        const report = await seedUser(owner, tenant.id);
        await placeUser(owner, tenant.id, report.id, { managerId: lead.id });
        const squad = await team('Squad', lead.id);
        const successor = await seedUser(owner, tenant.id);

        const neither = await deactivate(admin.cookie, lead.id);
        expectProblem(neither, 409, 'user-has-reports');
        expect(neither.body).toMatchObject({ reportCount: 1, teams: [{ id: squad.id, name: squad.name }] });
        expectProblem(await deactivate(admin.cookie, lead.id, { reassignReportsTo: successor.id }), 409, 'user-manages-teams');
        const teamsOnly = await deactivate(admin.cookie, lead.id, { reassignTeamsTo: successor.id });
        expectProblem(teamsOnly, 409, 'user-has-reports');
        expect(teamsOnly.body).not.toHaveProperty('teams');
        expect((await userRow(owner, tenant.id, lead.id)).status).toBe('ACTIVE');

        const other = await seedUser(owner, tenant.id);
        await deactivate(admin.cookie, lead.id, { reassignReportsTo: successor.id, reassignTeamsTo: other.id }).expect(200);
        expect((await userRow(owner, tenant.id, report.id)).managerId).toBe(successor.id);
        expect(await teamManager(squad.id)).toBe(other.id);
      });

      it('needs org:write covering each team to reassign it', async () => {
        const siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
        const lead = await seedUser(owner, tenant.id);
        await placeUser(owner, tenant.id, lead.id, { siteId: org.siteX.id });
        const squad = await team('Site squad', lead.id);
        const successor = await seedUser(owner, tenant.id);
        expectProblem(await deactivate(siteAdmin.cookie, lead.id, { reassignTeamsTo: successor.id }), 403, 'permission-denied');
        expect(await teamManager(squad.id)).toBe(lead.id);

        const hr = await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN');
        await deactivate(hr.cookie, lead.id, { reassignTeamsTo: successor.id }).expect(200);
      });

      it('never leaves a live team managed by a deactivated user when a team edit races the deactivation', async () => {
        for (let round = 0; round < 3; round++) {
          const lead = await seedUser(owner, tenant.id);
          const squad = await team('Race', (await seedUser(owner, tenant.id)).id);
          const [teamEdit, deactivation] = await Promise.all([
            apiPatch(t.server, `/teams/${squad.id}`).set('Cookie', admin.cookie).send({ managerId: lead.id }),
            deactivate(admin.cookie, lead.id),
          ]);
          const outcome = [teamEdit.status, deactivation.status].join();
          expect(['200,409', '400,200'], outcome).toContain(outcome);
          const manager = await teamManager(squad.id);
          const managerStatus = (await userRow(owner, tenant.id, manager!)).status;
          expect(managerStatus, outcome).toBe('ACTIVE');
        }
      });
    });

    it('does not count deactivated reports, and needs users:write over every report to reassign', async () => {
      const boss = await seedUser(owner, tenant.id);
      const gone = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      await placeUser(owner, tenant.id, gone.id, { managerId: boss.id });
      await deactivate(admin.cookie, boss.id).expect(200);

      const siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
      const lead = await seedUser(owner, tenant.id);
      const elsewhere = await seedUser(owner, tenant.id);
      const successor = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, lead.id, { siteId: org.siteX.id });
      await placeUser(owner, tenant.id, elsewhere.id, { siteId: org.siteY.id, managerId: lead.id });
      expectProblem(await deactivate(siteAdmin.cookie, lead.id, { reassignReportsTo: successor.id }), 403, 'out-of-scope');
      expect((await userRow(owner, tenant.id, elsewhere.id)).managerId).toBe(lead.id);
    });
  });

  describe('reactivate', () => {
    it('puts a user who set a password back to ACTIVE', async () => {
      const user = await seedUser(owner, tenant.id);
      await deactivate(admin.cookie, user.id).expect(200);
      const response = await reactivate(admin.cookie, user.id).expect(200);
      expect(bodyOf<{ status: string }>(response).status).toBe('ACTIVE');
      await apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier: user.email, password: TEST_PASSWORD }).expect(200);
      expectProblem(await reactivate(admin.cookie, user.id), 409, 'user-not-deactivated');
    });

    it('puts a user who never set a password back to INVITED, with a new invitation', async () => {
      const user = await createUserViaApi(t.server, admin.cookie);
      await deactivate(admin.cookie, user.id).expect(200);
      const sent = t.invitations.to(user.email).length;
      const response = await reactivate(admin.cookie, user.id).expect(200);
      expect(bodyOf<{ status: string; invitationExpiresAt: string }>(response)).toMatchObject({ status: 'INVITED' });
      expect(t.invitations.to(user.email)).toHaveLength(sent + 1);
      expect((await auditActions(owner, tenant.id, user.id)).map((a) => a.action)).toEqual(['user.created', 'user.deactivated', 'user.reactivated']);
    });

    it('refuses while the user is placed on a deactivated unit or manager', async () => {
      const site = await runInTenant(owner, tenant.id, (tx) =>
        tx.site.create({ data: { tenantId: tenant.id, name: `Closing ${randomUUID().slice(0, 6)}`, timezone: 'UTC', legalEntityId: org.legalEntity.id } }),
      );
      const user = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, user.id, { siteId: site.id });
      await deactivate(admin.cookie, user.id).expect(200);
      await runInTenant(owner, tenant.id, (tx) => tx.site.update({ where: { id: site.id }, data: { deletedAt: new Date() } }));

      const response = await reactivate(admin.cookie, user.id);
      expectProblem(response, 409, 'user-placement-inactive');
      expect(response.body).toMatchObject({ fields: ['siteId'] });
    });

    it('needs users:write in scope', async () => {
      const siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
      const manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
      const user = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, user.id, { siteId: org.siteY.id, managerId: manager.user.id });
      await deactivate(admin.cookie, user.id).expect(200);

      expectProblem(await reactivate(siteAdmin.cookie, user.id), 403, 'out-of-scope');
      expectProblem(await reactivate(manager.cookie, user.id), 403, 'permission-denied');
      expect((await userRow(owner, tenant.id, user.id)).status).toBe('DEACTIVATED');
    });
  });

  describe('invitations', () => {
    it('resends with a fresh expiry, at most three times an hour', async () => {
      const user = await createUserViaApi(t.server, admin.cookie);
      t.clock.advance(60_000);
      const first = await resend(admin.cookie, user.id).expect(202);
      expect(bodyOf<{ invitationExpiresAt: string }>(first).invitationExpiresAt).toBe(new Date(t.clock.now().getTime() + INVITATION_TTL_DAYS * DAY_MS).toISOString());
      await resend(admin.cookie, user.id).expect(202);
      await resend(admin.cookie, user.id).expect(202);
      expect((await resend(admin.cookie, user.id)).status).toBe(429);
      expect(t.invitations.to(user.email)).toHaveLength(4);
      expect((await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'user.invitation_resent')).toHaveLength(3);
    });

    it('resends only to INVITED users', async () => {
      const active = await seedUser(owner, tenant.id);
      expectProblem(await resend(admin.cookie, active.id), 409, 'user-not-invited');
    });

    it('stops password setup once the invitation expires, until it is resent', async () => {
      const user = await createUserViaApi(t.server, admin.cookie);
      t.clock.advance(INVITATION_TTL_DAYS * DAY_MS + 60_000);
      await requestReset(user.email);
      expect(t.inbox.latestCodeFor(user.email)).toBeUndefined();

      admin = { ...admin, cookie: await signIn(t.server, tenant.slug, admin.user.email) };
      await resend(admin.cookie, user.id).expect(202);
      await requestReset(user.email);
      const code = t.inbox.latestCodeFor(user.email);
      expect(code).toMatch(/^\d{6}$/);
      await apiPost(t.server, '/auth/password-reset/confirm')
        .send({ tenantSlug: tenant.slug, identifier: user.email, code, newPassword: 'another fictional passphrase' })
        .expect(204);
      const row = await userRow(owner, tenant.id, user.id);
      expect(row.status).toBe('ACTIVE');
      expect(row.invitationExpiresAt).toBeNull();
      // Activation, not the invitation, opens the user's first active period.
      const periods = await runInTenant(owner, tenant.id, (tx) => tx.userActivePeriod.findMany({ where: { userId: user.id } }));
      expect(periods).toMatchObject([{ startedAt: t.clock.now(), endedAt: null }]);
    });
  });
});
