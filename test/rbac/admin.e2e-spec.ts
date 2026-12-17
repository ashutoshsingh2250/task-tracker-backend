import { Logger } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SecurityNoticeDispatcher } from '../../src/auth/notice/security-notice.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { PERMISSIONS } from '../../src/rbac/permissions.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant, seedUser } from '../support/auth-fixtures.js';
import {
  assignRole,
  createCustomRole,
  placeUser,
  seedOrg,
  seedSignedInUser,
  signIn,
  systemRoleId,
} from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface RoleBody {
  id: string;
  name: string;
  isSystem: boolean;
  systemKey: string | null;
  permissions: string[];
}

const problemType = (code: string) => `urn:task-tracker:problem:${code}`;

describe('Admin: roles and role assignments', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;

  const assignments = (userId: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.roleAssignment.findMany({ where: { userId }, include: { role: true } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('catalog and roles', () => {
    it('lists the permission catalog', async () => {
      const response = await apiGet(t.server, '/admin/permissions').set('Cookie', admin.cookie).expect(200);
      expect(bodyOf<{ permissions: string[] }>(response).permissions).toEqual([...PERMISSIONS]);
    });

    it('lists the five system roles first', async () => {
      const response = await apiGet(t.server, '/admin/roles').set('Cookie', admin.cookie).expect(200);
      const roles = bodyOf<RoleBody[]>(response);
      expect(roles.slice(0, 5).map((r) => [r.systemKey, r.isSystem])).toEqual([
        ['EMPLOYEE', true],
        ['HR_ADMIN', true],
        ['MANAGER', true],
        ['SITE_ADMIN', true],
        ['TENANT_ADMIN', true],
      ]);
    });

    it('creates and edits a custom role, auditing before and after', async () => {
      const name = `Shift supervisor ${randomUUID().slice(0, 6)}`;
      const created = await apiPost(t.server, '/admin/roles')
        .set('Cookie', admin.cookie)
        .send({ name, description: 'Approves attendance.', permissions: ['attendance:read', 'attendance:approve'] })
        .expect(201);
      const role = bodyOf<RoleBody>(created);
      expect(role).toMatchObject({ name, isSystem: false, systemKey: null, permissions: ['attendance:approve', 'attendance:read'] });

      const edited = await apiPatch(t.server, `/admin/roles/${role.id}`)
        .set('Cookie', admin.cookie)
        .send({ permissions: ['attendance:read', 'leave:read'] })
        .expect(200);
      expect(bodyOf<RoleBody>(edited).permissions).toEqual(['attendance:read', 'leave:read']);

      const audit = await auditActions(owner, tenant.id, role.id);
      expect(audit.map((a) => [a.action, a.actorType, a.actorId])).toEqual([
        ['role.created', 'USER', admin.user.id],
        ['role.updated', 'USER', admin.user.id],
      ]);
      expect(audit[1].before).toMatchObject({ permissions: ['attendance:approve', 'attendance:read'] });
      expect(audit[1].after).toMatchObject({ permissions: ['attendance:read', 'leave:read'] });
      expect(audit[1].requestId).toEqual(expect.any(String));
    });

    it('rejects keys outside the catalog and duplicate names', async () => {
      const unknown = await apiPost(t.server, '/admin/roles')
        .set('Cookie', admin.cookie)
        .send({ name: 'Bad keys', permissions: ['attendance:delete'] })
        .expect(400);
      expect(problemOf(unknown).errors?.[0].field).toBe('permissions');

      const taken = await apiPost(t.server, '/admin/roles')
        .set('Cookie', admin.cookie)
        .send({ name: 'tenant admin', permissions: [] })
        .expect(409);
      expect(problemOf(taken).type).toBe(problemType('role-name-taken'));
    });

    it('refuses to edit a system role, even for a Tenant Admin', async () => {
      const managerRole = await systemRoleId(owner, tenant.id, 'MANAGER');
      const response = await apiPatch(t.server, `/admin/roles/${managerRole}`)
        .set('Cookie', admin.cookie)
        .send({ permissions: ['users:read'] })
        .expect(409);
      expect(problemOf(response).type).toBe(problemType('system-role-immutable'));
      const unchanged = await runInTenant(owner, tenant.id, (tx) => tx.rolePermission.count({ where: { roleId: managerRole } }));
      expect(unchanged).toBe(12);
    });
  });

  describe('assignments', () => {
    it('assigns and removes a role, auditing both', async () => {
      const user = await seedUser(owner, tenant.id);
      const roleId = await systemRoleId(owner, tenant.id, 'EMPLOYEE');
      const created = await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', admin.cookie)
        .send({ userId: user.id, roleId, scope: 'SELF' })
        .expect(201);
      const assignment = bodyOf<{ id: string; scope: string; role: RoleBody }>(created);
      expect(assignment).toMatchObject({ scope: 'SELF', role: { systemKey: 'EMPLOYEE' } });

      const listed = await apiGet(t.server, `/admin/users/${user.id}/role-assignments`).set('Cookie', admin.cookie).expect(200);
      expect(bodyOf<{ id: string }[]>(listed).map((a) => a.id)).toEqual([assignment.id]);

      await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', admin.cookie)
        .send({ userId: user.id, roleId, scope: 'SELF' })
        .expect(409);

      await apiDelete(t.server, `/admin/role-assignments/${assignment.id}`).set('Cookie', admin.cookie).expect(204);
      expect(await assignments(user.id)).toEqual([]);
      const audit = await auditActions(owner, tenant.id, assignment.id);
      expect(audit.map((a) => a.action)).toEqual(['role_assignment.created', 'role_assignment.deleted']);
      expect(audit[0].after).toMatchObject({ userId: user.id, roleId, scope: 'SELF', scopeId: null });
      expect(audit[1].before).toMatchObject({ userId: user.id, roleId, scope: 'SELF', scopeId: null });
    });

    it('checks the scope target', async () => {
      const user = await seedUser(owner, tenant.id);
      const roleId = await systemRoleId(owner, tenant.id, 'MANAGER');
      const missing = await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', admin.cookie)
        .send({ userId: user.id, roleId, scope: 'TEAM' })
        .expect(400);
      expect(problemOf(missing).errors?.[0].field).toBe('scopeId');
      await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', admin.cookie)
        .send({ userId: user.id, roleId, scope: 'TEAM', scopeId: randomUUID() })
        .expect(400);
      await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', admin.cookie)
        .send({ userId: user.id, roleId, scope: 'TENANT', scopeId: randomUUID() })
        .expect(400);
    });
  });

  describe('escalation', () => {
    it('cannot create or extend a role with a permission the actor lacks', async () => {
      const roleManager = await createCustomRole(owner, tenant.id, ['roles:manage', 'users:read']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId: roleManager });

      const create = await apiPost(t.server, '/admin/roles')
        .set('Cookie', actor.cookie)
        .send({ name: `Exporters ${randomUUID().slice(0, 6)}`, permissions: ['attendance:export'] })
        .expect(403);
      expect(problemOf(create).detail).toContain('attendance:export');

      const ownRole = await apiPost(t.server, '/admin/roles')
        .set('Cookie', actor.cookie)
        .send({ name: `Readers ${randomUUID().slice(0, 6)}`, permissions: ['users:read'] })
        .expect(201);
      await apiPatch(t.server, `/admin/roles/${bodyOf<RoleBody>(ownRole).id}`)
        .set('Cookie', actor.cookie)
        .send({ permissions: ['users:read', 'billing:manage'] })
        .expect(403);
    });

    it('cannot assign a role holding permissions the actor lacks, including Tenant Admin to themselves', async () => {
      const roleManager = await createCustomRole(owner, tenant.id, ['roles:manage', 'users:read']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId: roleManager });
      const tenantAdmin = await systemRoleId(owner, tenant.id, 'TENANT_ADMIN');

      const self = await apiPost(t.server, '/admin/role-assignments')
        .set('Cookie', actor.cookie)
        .send({ userId: actor.user.id, roleId: tenantAdmin, scope: 'TENANT' })
        .expect(403);
      expect(problemOf(self).type).toBe(problemType('permission-denied'));
      expect(await assignments(actor.user.id)).toHaveLength(1);
    });

    it('cannot assign outside the actor’s own scope', async () => {
      const org = await seedOrg(owner, tenant.id);
      const siteRoleManager = await createCustomRole(owner, tenant.id, ['roles:manage', 'users:read']);
      const readers = await createCustomRole(owner, tenant.id, ['users:read']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId: siteRoleManager }, 'SITE', org.siteX.id);
      const [atX, atY] = [await seedUser(owner, tenant.id), await seedUser(owner, tenant.id)];
      await placeUser(owner, tenant.id, atX.id, { siteId: org.siteX.id });
      await placeUser(owner, tenant.id, atY.id, { siteId: org.siteY.id });
      const assign = (userId: string, scope: string, scopeId?: string) =>
        apiPost(t.server, '/admin/role-assignments').set('Cookie', actor.cookie).send({ userId, roleId: readers, scope, scopeId });

      await assign(atX.id, 'SITE', org.siteX.id).expect(201);
      expect(problemOf(await assign(atX.id, 'SITE', org.siteY.id).expect(403)).type).toBe(problemType('out-of-scope'));
      expect(problemOf(await assign(atY.id, 'SITE', org.siteX.id).expect(403)).type).toBe(problemType('out-of-scope'));
      await assign(atX.id, 'TENANT').expect(403);
      await assign(atX.id, 'REPORTS').expect(403);
      await assign(atX.id, 'SELF').expect(201);
      await assign(atY.id, 'SELF').expect(403);
    });

    it('cannot remove an assignment it could not have made', async () => {
      const org = await seedOrg(owner, tenant.id);
      const siteRoleManager = await createCustomRole(owner, tenant.id, ['roles:manage', 'users:read']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId: siteRoleManager }, 'SITE', org.siteX.id);
      const otherAdmin = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, otherAdmin.id, { siteId: org.siteX.id });
      const adminAssignment = await assignRole(owner, tenant.id, otherAdmin.id, 'TENANT_ADMIN');

      await apiDelete(t.server, `/admin/role-assignments/${adminAssignment}`).set('Cookie', actor.cookie).expect(403);
      expect(await assignments(otherAdmin.id)).toHaveLength(1);
    });
  });

  describe('a revoked role', () => {
    it('stops working on the next request of the same session', async () => {
      const roleManager = await createCustomRole(owner, tenant.id, ['roles:manage']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId: roleManager });
      await apiGet(t.server, '/admin/permissions').set('Cookie', actor.cookie).expect(200);

      await apiDelete(t.server, `/admin/role-assignments/${actor.assignmentId}`).set('Cookie', admin.cookie).expect(204);
      const denied = await apiGet(t.server, '/admin/permissions').set('Cookie', actor.cookie).expect(403);
      expect(problemOf(denied).type).toBe(problemType('permission-denied'));
    });

    it('loses a removed permission on the next request when the role is edited', async () => {
      const roleId = await createCustomRole(owner, tenant.id, ['roles:manage', 'users:read']);
      const actor = await seedSignedInUser(owner, t.server, tenant, { roleId });
      await apiGet(t.server, '/admin/roles').set('Cookie', actor.cookie).expect(200);
      await apiPatch(t.server, `/admin/roles/${roleId}`).set('Cookie', admin.cookie).send({ permissions: ['users:read'] }).expect(200);
      await apiGet(t.server, '/admin/roles').set('Cookie', actor.cookie).expect(403);
    });
  });
});

describe('Admin: last Tenant Admin protection', () => {
  let t: TestApp;
  let owner: PrismaClient;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('refuses to remove the last active Tenant Admin, and allows it once there is another', async () => {
    const tenant = await seedTenant(owner);
    const first = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');

    const refused = await apiDelete(t.server, `/admin/role-assignments/${first.assignmentId}`).set('Cookie', first.cookie).expect(409);
    expect(problemOf(refused).type).toBe(problemType('last-tenant-admin'));

    const invited = await seedUser(owner, tenant.id, { status: 'INVITED' });
    await assignRole(owner, tenant.id, invited.id, 'TENANT_ADMIN');
    await apiDelete(t.server, `/admin/role-assignments/${first.assignmentId}`).set('Cookie', first.cookie).expect(409);

    const second = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    await apiDelete(t.server, `/admin/role-assignments/${first.assignmentId}`).set('Cookie', second.cookie).expect(204);
    await apiDelete(t.server, `/admin/role-assignments/${second.assignmentId}`).set('Cookie', second.cookie).expect(409);
  });

  it('counts only tenant-scope assignments as Tenant Admins', async () => {
    const tenant = await seedTenant(owner);
    const org = await seedOrg(owner, tenant.id);
    const only = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    const siteScoped = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, siteScoped.id, 'TENANT_ADMIN', 'SITE', org.siteX.id);
    await apiDelete(t.server, `/admin/role-assignments/${only.assignmentId}`).set('Cookie', only.cookie).expect(409);
  });

  it('lets only one of two concurrent removals through', async () => {
    const tenant = await seedTenant(owner);
    const a = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    const b = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    const results = await Promise.all([
      apiDelete(t.server, `/admin/role-assignments/${b.assignmentId}`).set('Cookie', a.cookie),
      apiDelete(t.server, `/admin/role-assignments/${a.assignmentId}`).set('Cookie', b.cookie),
    ]);
    // The loser is refused as the last admin (409) or, if it reloads grants after the winner commits, because
    // its own Tenant Admin role is gone (403).
    const statuses = results.map((r) => r.status).sort();
    expect(statuses[0]).toBe(204);
    expect([403, 409]).toContain(statuses[1]);
    const left = await runInTenant(owner, tenant.id, (tx) =>
      tx.roleAssignment.count({ where: { scope: 'TENANT', role: { systemKey: 'TENANT_ADMIN' } } }),
    );
    expect(left).toBe(1);
  });
});

describe('Admin: unlock and MFA reset', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let hr: Awaited<ReturnType<typeof seedSignedInUser>>;

  const stored = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    hr = await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('unlocks a locked user and audits who did it', async () => {
    const user = await seedUser(owner, tenant.id);
    const lockedAt = new Date();
    await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: user.id }, data: { lockedAt, failedLoginCount: 10 } }));

    const response = await apiPost(t.server, `/admin/users/${user.id}/unlock`).set('Cookie', hr.cookie).expect(200);
    expect(bodyOf(response)).toEqual({ result: 'unlocked' });
    expect(await stored(user.id)).toMatchObject({ lockedAt: null, failedLoginCount: 0 });
    const [audit] = (await auditActions(owner, tenant.id, user.id)).filter((a) => a.action === 'auth.account_unlocked');
    expect(audit).toMatchObject({
      actorType: 'USER',
      actorId: hr.user.id,
      before: { lockedAt: lockedAt.toISOString(), failedLoginCount: 10 },
      after: { lockedAt: null, failedLoginCount: 0, source: 'admin' },
    });

    expect(bodyOf(await apiPost(t.server, `/admin/users/${user.id}/unlock`).set('Cookie', hr.cookie).expect(200))).toEqual({
      result: 'not-locked',
    });
    await apiPost(t.server, `/admin/users/${randomUUID()}/unlock`).set('Cookie', hr.cookie).expect(404);
    await apiPost(t.server, '/admin/users/not-a-uuid/unlock').set('Cookie', hr.cookie).expect(400);
  });

  /** A signed-in user with MFA on, three recovery codes, and a second session. */
  async function seedMfaUser(locale = 'en') {
    const target = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const secondCookie = await signIn(t.server, tenant.slug, target.user.email);
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.user.update({
        where: { id: target.user.id },
        data: { locale, mfaEnabledAt: new Date(), mfaSecretEnc: randomBytes(48), mfaLastUsedStep: 1 },
      });
      await tx.mfaRecoveryCode.createMany({
        data: [1, 2, 3].map((n) => ({ tenantId: tenant.id, userId: target.user.id, codeHash: `fictional-hash-${n}` })),
      });
    });
    return { ...target, cookies: [target.cookie, secondCookie] };
  }

  const noticesFor = (email: string) => t.notices.sent.filter((n) => n.recipient === email);

  it('resets MFA: turns it off, deletes recovery codes, and audits without secrets', async () => {
    const target = await seedMfaUser();

    const response = await apiPost(t.server, `/admin/users/${target.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);
    expect(bodyOf(response)).toEqual({ result: 'reset' });
    expect(await stored(target.user.id)).toMatchObject({ mfaEnabledAt: null, mfaSecretEnc: null, mfaLastUsedStep: null });
    const codes = await runInTenant(owner, tenant.id, (tx) => tx.mfaRecoveryCode.count({ where: { userId: target.user.id } }));
    expect(codes).toBe(0);

    const audit = (await auditActions(owner, tenant.id, target.user.id)).filter((a) => a.action === 'auth.mfa_reset');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: hr.user.id,
      before: { enrollmentPending: false },
      after: { mfaEnabledAt: null, recoveryCodesDeleted: 3, sessionsRevoked: 2 },
    });
    expect(auditText(audit)).not.toContain('fictional-hash');

    const again = await apiPost(t.server, `/admin/users/${target.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);
    expect(bodyOf(again)).toEqual({ result: 'not-enrolled' });
  });

  it("revokes every session of the target user, and only theirs", async () => {
    const target = await seedMfaUser();
    await apiPost(t.server, `/admin/users/${target.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);

    for (const cookie of target.cookies) {
      await apiGet(t.server, '/auth/session').set('Cookie', cookie).expect(401);
    }
    const open = await runInTenant(owner, tenant.id, (tx) =>
      tx.session.count({ where: { userId: target.user.id, revokedAt: null } }),
    );
    expect(open).toBe(0);
    await apiGet(t.server, '/auth/session').set('Cookie', hr.cookie).expect(200);
  });

  it('emails the target a notice after the reset, in their language, without codes or secrets', async () => {
    const target = await seedMfaUser();
    await apiPost(t.server, `/admin/users/${target.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);

    const sent = noticesFor(target.user.email);
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toMatchObject({ kind: 'mfa_reset', locale: 'en' });
    expect(sent[0].message.occurredAt.getTime()).toBeLessThanOrEqual(Date.now());

    const hindi = await seedMfaUser('hi');
    await apiPost(t.server, `/admin/users/${hindi.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);
    expect(noticesFor(hindi.user.email).map((n) => n.message.locale)).toEqual(['hi']);
  });

  it('sends no notice when nothing was reset or the reset was refused', async () => {
    const plain = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    await apiPost(t.server, `/admin/users/${plain.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);
    expect(noticesFor(plain.user.email)).toEqual([]);

    const tenantAdmin = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, tenantAdmin.id, 'TENANT_ADMIN');
    await runInTenant(owner, tenant.id, (tx) =>
      tx.user.update({ where: { id: tenantAdmin.id }, data: { mfaEnabledAt: new Date(), mfaSecretEnc: randomBytes(48) } }),
    );
    await apiPost(t.server, `/admin/users/${tenantAdmin.id}/mfa-reset`).set('Cookie', hr.cookie).expect(403);
    expect(noticesFor(tenantAdmin.email)).toEqual([]);
  });

  it('keeps the reset when the notice cannot be queued, and logs it', async () => {
    const target = await seedMfaUser();
    const dispatcher = t.app.get(SecurityNoticeDispatcher);
    const dispatch = vi.spyOn(dispatcher, 'dispatch').mockRejectedValueOnce(new Error('queue unavailable'));
    const logged = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await apiPost(t.server, `/admin/users/${target.user.id}/mfa-reset`).set('Cookie', hr.cookie).expect(200);
      expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ userId: target.user.id, kind: 'mfa_reset' }));
      expect(logged.mock.calls.map((c) => String(c[0]))).toContainEqual(expect.stringContaining('notice for user'));
    } finally {
      dispatch.mockRestore();
      logged.mockRestore();
    }
    expect(await stored(target.user.id)).toMatchObject({ mfaEnabledAt: null });
    await apiGet(t.server, '/auth/session').set('Cookie', target.cookie).expect(401);
  });

  it('refuses to reset MFA for someone who holds permissions the actor lacks', async () => {
    const tenantAdmin = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, tenantAdmin.id, 'TENANT_ADMIN');
    await apiPost(t.server, `/admin/users/${tenantAdmin.id}/mfa-reset`).set('Cookie', hr.cookie).expect(403);
  });

  it('denies both actions to a role without users:write', async () => {
    const manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER');
    const user = await seedUser(owner, tenant.id);
    await apiPost(t.server, `/admin/users/${user.id}/unlock`).set('Cookie', manager.cookie).expect(403);
    await apiPost(t.server, `/admin/users/${user.id}/mfa-reset`).set('Cookie', manager.cookie).expect(403);
  });
});

describe('GET /auth/me', () => {
  let t: TestApp;
  let owner: PrismaClient;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('returns the effective permissions and scopes of the signed-in user', async () => {
    const tenant = await seedTenant(owner);
    const org = await seedOrg(owner, tenant.id);
    const actor = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'TEAM', org.teamA.id);
    await assignRole(owner, tenant.id, actor.user.id, 'EMPLOYEE', 'SELF');

    const me = bodyOf<{ userId: string; tenantName: string; permissions: string[]; grants: { systemKey: string; scope: string; scopeId: string | null }[] }>(
      await apiGet(t.server, '/auth/me').set('Cookie', actor.cookie).expect(200),
    );
    expect(me.userId).toBe(actor.user.id);
    expect(me.tenantName).toBe(tenant.name);
    expect(me.permissions).toEqual(
      ['attendance:approve', 'attendance:read', 'attendance:write', 'leave:approve', 'leave:read', 'org:read', 'reports:read', 'tasks:assign', 'tasks:read', 'tasks:write', 'timesheets:approve', 'timesheets:read', 'users:read'],
    );
    expect(me.grants.map((g) => [g.systemKey, g.scope, g.scopeId])).toEqual([
      ['MANAGER', 'TEAM', org.teamA.id],
      ['EMPLOYEE', 'SELF', null],
    ]);
  });

  it('returns no permissions for a user without roles', async () => {
    const tenant = await seedTenant(owner);
    const actor = await seedSignedInUser(owner, t.server, tenant);
    const me = bodyOf<{ permissions: string[]; grants: unknown[] }>(await apiGet(t.server, '/auth/me').set('Cookie', actor.cookie).expect(200));
    expect(me).toMatchObject({ permissions: [], grants: [] });
  });

  it('needs a session', async () => {
    await apiGet(t.server, '/auth/me').expect(401);
  });
});
