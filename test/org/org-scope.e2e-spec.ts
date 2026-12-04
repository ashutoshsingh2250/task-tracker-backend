import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit, listAll, problemType } from '../support/org-fixtures.js';
import { createCustomRole, placeUser, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;
type TreeNode = { id: string; departments: TreeNode[]; teams: { id: string }[] };
interface Tree {
  legalEntities: { id: string; sites: { id: string }[] }[];
  sites: { id: string }[];
  departments: TreeNode[];
  teams: { id: string }[];
}

/** Every unit id in the tree, so a test can say exactly what a caller sees. */
function treeIds(tree: Tree): string[] {
  const walk = (node: TreeNode): string[] => [node.id, ...node.departments.flatMap(walk), ...node.teams.map((tm) => tm.id)];
  return [
    ...tree.legalEntities.flatMap((e) => [e.id, ...e.sites.map((s) => s.id)]),
    ...tree.sites.map((s) => s.id),
    ...tree.departments.flatMap(walk),
    ...tree.teams.map((tm) => tm.id),
  ].sort();
}

describe('Org structure scope', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Signed;
  const org = {} as {
    entity1: string;
    entity2: string;
    siteX: string;
    siteY: string;
    root: string;
    sub: string;
    other: string;
    teamA: string;
    teamB: string;
  };
  const as = {} as Record<'siteAdmin' | 'siteEditor' | 'entityEditor' | 'manager' | 'reportsManager' | 'hrDepartment', Signed>;

  const denied = (response: { status: number; body: unknown }, code: 'permission-denied' | 'out-of-scope') => {
    expect(response.status).toBe(403);
    expect((response.body as { type: string }).type).toBe(problemType(code));
  };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    const c = admin.cookie;
    org.entity1 = await createUnit(t.server, c, 'legal-entities', {});
    org.entity2 = await createUnit(t.server, c, 'legal-entities', {});
    org.siteX = await createUnit(t.server, c, 'sites', { legalEntityId: org.entity1 });
    org.siteY = await createUnit(t.server, c, 'sites', { legalEntityId: org.entity2 });
    org.root = await createUnit(t.server, c, 'departments', {});
    org.sub = await createUnit(t.server, c, 'departments', { parentId: org.root });
    org.other = await createUnit(t.server, c, 'departments', {});
    org.teamA = await createUnit(t.server, c, 'teams', { departmentId: org.sub });
    org.teamB = await createUnit(t.server, c, 'teams', { departmentId: org.other });

    const orgEditor = await createCustomRole(owner, tenant.id, ['org:read', 'org:write']);
    as.siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX);
    as.siteEditor = await seedSignedInUser(owner, t.server, tenant, { roleId: orgEditor }, 'SITE', org.siteX);
    as.entityEditor = await seedSignedInUser(owner, t.server, tenant, { roleId: orgEditor }, 'LEGAL_ENTITY', org.entity1);
    as.manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'TEAM', org.teamA);
    as.reportsManager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
    as.hrDepartment = await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN', 'DEPARTMENT', org.root);

    const report = await seedUser(owner, tenant.id);
    await placeUser(owner, tenant.id, report.id, { managerId: as.reportsManager.user.id, siteId: org.siteY, teamId: org.teamB });
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('Site Admin (org:read at one site, no org:write)', () => {
    it('reads its own site and is refused another site and the legal entities', async () => {
      const cookie = as.siteAdmin.cookie;
      await apiGet(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).expect(200);
      denied(await apiGet(t.server, `/sites/${org.siteY}`).set('Cookie', cookie), 'out-of-scope');
      denied(await apiGet(t.server, `/legal-entities/${org.entity1}`).set('Cookie', cookie), 'out-of-scope');
      expect((await listAll<{ id: string }>(t.server, cookie, '/sites')).map((s) => s.id)).toEqual([org.siteX]);
      expect(await listAll(t.server, cookie, '/legal-entities')).toEqual([]);
      expect(await listAll(t.server, cookie, '/teams')).toEqual([]);
    });

    it('sees only its site in the tree, at the top level', async () => {
      const tree = bodyOf<Tree>(await apiGet(t.server, '/org-tree').set('Cookie', as.siteAdmin.cookie).expect(200));
      expect(tree).toEqual({ legalEntities: [], sites: [expect.objectContaining({ id: org.siteX })], departments: [], teams: [] });
    });

    it('cannot change any site, its own included', async () => {
      const cookie = as.siteAdmin.cookie;
      for (const site of [org.siteX, org.siteY]) {
        denied(await apiPatch(t.server, `/sites/${site}`).set('Cookie', cookie).send({ name: 'Renamed' }), 'permission-denied');
        denied(await apiDelete(t.server, `/sites/${site}`).set('Cookie', cookie), 'permission-denied');
      }
      denied(await apiPost(t.server, '/sites').set('Cookie', cookie).send({ name: 'New', timezone: 'UTC' }), 'permission-denied');
    });
  });

  describe('org:write at one site', () => {
    it('edits its own site and is refused another', async () => {
      const cookie = as.siteEditor.cookie;
      await apiPatch(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).send({ address: 'Gate 2' }).expect(200);
      denied(await apiPatch(t.server, `/sites/${org.siteY}`).set('Cookie', cookie).send({ address: 'Gate 2' }), 'out-of-scope');
      const siteY = await runInTenant(owner, tenant.id, (tx) => tx.site.findUniqueOrThrow({ where: { id: org.siteY } }));
      expect(siteY.address).toBeNull();
    });

    it('needs tenant scope to create, move, or deactivate a site', async () => {
      const cookie = as.siteEditor.cookie;
      const created = await apiPost(t.server, '/sites').set('Cookie', cookie).send({ name: 'New', timezone: 'UTC', legalEntityId: org.entity1 });
      denied(created, 'out-of-scope');
      expect(problemOf(created).detail).toBe('Creating a site needs org:write at tenant scope.');
      denied(await apiPatch(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).send({ legalEntityId: org.entity2 }), 'out-of-scope');
      denied(await apiDelete(t.server, `/sites/${org.siteX}`).set('Cookie', cookie), 'out-of-scope');
    });
  });

  describe('org:write at a legal entity', () => {
    it('edits the entity and its sites, not other sites, and cannot create a site even under its entity', async () => {
      const cookie = as.entityEditor.cookie;
      await apiPatch(t.server, `/legal-entities/${org.entity1}`).set('Cookie', cookie).send({ name: `Entity one ${org.entity1.slice(0, 4)}` }).expect(200);
      await apiPatch(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).send({ address: 'Main gate' }).expect(200);
      denied(await apiPatch(t.server, `/sites/${org.siteY}`).set('Cookie', cookie).send({ address: 'Main gate' }), 'out-of-scope');
      denied(await apiPatch(t.server, `/legal-entities/${org.entity2}`).set('Cookie', cookie).send({ name: 'Taken' }), 'out-of-scope');
      denied(
        await apiPost(t.server, '/sites').set('Cookie', cookie).send({ name: 'New', timezone: 'UTC', legalEntityId: org.entity1 }),
        'out-of-scope',
      );
    });
  });

  describe('Manager (org:read only)', () => {
    it('cannot create, edit, or deactivate any org unit', async () => {
      const cookie = as.manager.cookie;
      const attempts = [
        apiPost(t.server, '/legal-entities').set('Cookie', cookie).send({ name: 'New' }),
        apiPost(t.server, '/sites').set('Cookie', cookie).send({ name: 'New', timezone: 'UTC' }),
        apiPost(t.server, '/departments').set('Cookie', cookie).send({ name: 'New' }),
        apiPost(t.server, '/teams').set('Cookie', cookie).send({ name: 'New' }),
        apiPatch(t.server, `/teams/${org.teamA}`).set('Cookie', cookie).send({ name: 'Renamed' }),
        apiPatch(t.server, `/departments/${org.sub}`).set('Cookie', cookie).send({ name: 'Renamed' }),
        apiPatch(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).send({ name: 'Renamed' }),
        apiDelete(t.server, `/teams/${org.teamA}`).set('Cookie', cookie),
        apiDelete(t.server, `/departments/${org.sub}`).set('Cookie', cookie),
      ];
      for (const attempt of attempts) {
        denied(await attempt, 'permission-denied');
      }
      const team = await runInTenant(owner, tenant.id, (tx) => tx.team.findUniqueOrThrow({ where: { id: org.teamA } }));
      expect(team.deletedAt).toBeNull();
      expect(team.name).not.toBe('Renamed');
    });

    it('reads its own team only', async () => {
      const cookie = as.manager.cookie;
      await apiGet(t.server, `/teams/${org.teamA}`).set('Cookie', cookie).expect(200);
      denied(await apiGet(t.server, `/teams/${org.teamB}`).set('Cookie', cookie), 'out-of-scope');
      denied(await apiGet(t.server, `/departments/${org.sub}`).set('Cookie', cookie), 'out-of-scope');
      const tree = bodyOf<Tree>(await apiGet(t.server, '/org-tree').set('Cookie', cookie).expect(200));
      expect(treeIds(tree)).toEqual([org.teamA]);
    });

    it('with REPORTS scope, reads the site and team where its reports are placed', async () => {
      const tree = bodyOf<Tree>(await apiGet(t.server, '/org-tree').set('Cookie', as.reportsManager.cookie).expect(200));
      expect(treeIds(tree)).toEqual([org.siteY, org.teamB].sort());
      denied(await apiGet(t.server, `/sites/${org.siteX}`).set('Cookie', as.reportsManager.cookie), 'out-of-scope');
    });
  });

  describe('HR Admin at department scope', () => {
    it('reaches subdepartments and their teams, and nothing outside the department', async () => {
      const cookie = as.hrDepartment.cookie;
      const tree = bodyOf<Tree>(await apiGet(t.server, '/org-tree').set('Cookie', cookie).expect(200));
      expect(treeIds(tree)).toEqual([org.root, org.sub, org.teamA].sort());
      expect(tree.departments.map((d) => d.id)).toEqual([org.root]);

      await apiPatch(t.server, `/teams/${org.teamA}`).set('Cookie', cookie).send({ name: `Team A ${org.teamA.slice(0, 4)}` }).expect(200);
      await apiPatch(t.server, `/departments/${org.sub}`).set('Cookie', cookie).send({ name: `Sub ${org.sub.slice(0, 4)}` }).expect(200);
      denied(await apiPatch(t.server, `/teams/${org.teamB}`).set('Cookie', cookie).send({ name: 'Taken' }), 'out-of-scope');
      denied(await apiPatch(t.server, `/sites/${org.siteX}`).set('Cookie', cookie).send({ name: 'Taken' }), 'out-of-scope');
      denied(await apiPost(t.server, '/departments').set('Cookie', cookie).send({ name: 'New', parentId: org.root }), 'out-of-scope');
      denied(await apiPatch(t.server, `/teams/${org.teamA}`).set('Cookie', cookie).send({ departmentId: org.root }), 'out-of-scope');
    });

    it('reaches people in subdepartments with its other permissions too', async () => {
      const inSub = await seedUser(owner, tenant.id);
      const elsewhere = await seedUser(owner, tenant.id);
      await placeUser(owner, tenant.id, inSub.id, { departmentId: org.sub });
      await placeUser(owner, tenant.id, elsewhere.id, { departmentId: org.other });
      const cookie = as.hrDepartment.cookie;
      await apiPost(t.server, `/admin/users/${inSub.id}/unlock`).set('Cookie', cookie).expect(200);
      denied(await apiPost(t.server, `/admin/users/${elsewhere.id}/unlock`).set('Cookie', cookie), 'out-of-scope');
    });
  });

  it('records no audit entry for a refused write', async () => {
    const before = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { entityId: org.siteY } }));
    await apiPatch(t.server, `/sites/${org.siteY}`).set('Cookie', as.siteEditor.cookie).send({ name: 'Nope' }).expect(403);
    await apiPatch(t.server, `/sites/${org.siteY}`).set('Cookie', as.manager.cookie).send({ name: 'Nope' }).expect(403);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { entityId: org.siteY } }))).toBe(before);
  });

  it('still lets a tenant-scope writer do all of it', async () => {
    const team = await createUnit(t.server, admin.cookie, 'teams', { departmentId: org.other });
    await apiPatch(t.server, `/teams/${team}`).set('Cookie', admin.cookie).send({ departmentId: org.sub }).expect(200);
    await apiDelete(t.server, `/teams/${team}`).set('Cookie', admin.cookie).expect(204);
  });
});
