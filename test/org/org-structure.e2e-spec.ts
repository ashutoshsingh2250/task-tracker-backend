import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { createUnit, listAll, problemType, unitName } from '../support/org-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Site {
  id: string;
  name: string;
  legalEntityId: string | null;
  address: string | null;
  timezone: string;
}

describe('Org structure: CRUD, validation, pagination, audit', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;

  const audits = (entityId: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ where: { entityId }, orderBy: { id: 'asc' } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('legal entities', () => {
    it('creates, reads, and renames one, auditing before and after in the same transaction', async () => {
      const name = unitName('Acme Logistics');
      const created = await apiPost(t.server, '/legal-entities').set('Cookie', admin.cookie).send({ name: `  ${name}  ` }).expect(201);
      const entity = bodyOf<{ id: string; name: string; createdAt: string }>(created);
      expect(entity.name).toBe(name);
      expect(entity.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);

      await apiGet(t.server, `/legal-entities/${entity.id}`).set('Cookie', admin.cookie).expect(200);
      const renamed = await apiPatch(t.server, `/legal-entities/${entity.id}`).set('Cookie', admin.cookie).send({ name: `${name} Ltd` }).expect(200);
      expect(bodyOf<{ name: string }>(renamed).name).toBe(`${name} Ltd`);

      const rows = await audits(entity.id);
      expect(rows.map((r) => r.action)).toEqual(['legal_entity.created', 'legal_entity.updated']);
      expect(rows.every((r) => r.actorType === 'USER' && r.actorId === admin.user.id && r.requestId)).toBe(true);
      expect(rows[0].before).toBeNull();
      expect(rows[0].after).toEqual({ id: entity.id, name });
      expect(rows[1].before).toEqual({ id: entity.id, name });
      expect(rows[1].after).toEqual({ id: entity.id, name: `${name} Ltd` });
    });

    it('rejects a duplicate name, ignoring case, and writes no audit entry for it', async () => {
      const name = unitName('Dup entity');
      await createUnit(t.server, admin.cookie, 'legal-entities', { name });
      const before = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count());
      const response = await apiPost(t.server, '/legal-entities').set('Cookie', admin.cookie).send({ name: name.toUpperCase() }).expect(409);
      expect(problemOf(response)).toMatchObject({ type: problemType('org-name-taken'), status: 409 });
      expect(await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count())).toBe(before);
    });

    it('rejects an empty name, an empty update, and unknown fields', async () => {
      const id = await createUnit(t.server, admin.cookie, 'legal-entities', {});
      const blank = await apiPost(t.server, '/legal-entities').set('Cookie', admin.cookie).send({ name: '   ' }).expect(400);
      expect(problemOf(blank).errors).toEqual([{ field: 'name', messages: ['Enter a name.'] }]);
      const empty = await apiPatch(t.server, `/legal-entities/${id}`).set('Cookie', admin.cookie).send({}).expect(400);
      expect(problemOf(empty).errors?.[0].field).toBe('name');
      const extra = await apiPost(t.server, '/legal-entities').set('Cookie', admin.cookie).send({ name: unitName('X'), tenantId: tenant.id }).expect(400);
      expect(problemOf(extra).errors?.map((e) => e.field)).toEqual(['tenantId']);
    });
  });

  describe('sites', () => {
    it('creates a site with a valid IANA timezone and returns its fields', async () => {
      const legalEntityId = await createUnit(t.server, admin.cookie, 'legal-entities', {});
      const name = unitName('Pune warehouse');
      const response = await apiPost(t.server, '/sites')
        .set('Cookie', admin.cookie)
        .send({ name, timezone: 'Asia/Kolkata', address: 'Plot 12, Chakan', legalEntityId })
        .expect(201);
      expect(bodyOf<Site>(response)).toMatchObject({ name, timezone: 'Asia/Kolkata', address: 'Plot 12, Chakan', legalEntityId });
      const changed = await apiPatch(t.server, `/sites/${bodyOf<Site>(response).id}`)
        .set('Cookie', admin.cookie)
        .send({ timezone: 'America/New_York', address: null })
        .expect(200);
      expect(bodyOf<Site>(changed)).toMatchObject({ timezone: 'America/New_York', address: null });
    });

    it.each(['Mars/Olympus_Mons', 'Asia/Kolkatta', '+05:30', 'IST', '', 'Asia/../Kolkata'])('rejects the timezone %j', async (timezone) => {
      const response = await apiPost(t.server, '/sites').set('Cookie', admin.cookie).send({ name: unitName('Site'), timezone }).expect(400);
      expect(problemOf(response)).toMatchObject({
        type: problemType('validation-failed'),
        errors: [{ field: 'timezone', messages: ['Use an IANA timezone, for example Asia/Kolkata.'] }],
      });
    });

    it('rejects a missing timezone, and an invalid one on update', async () => {
      const missing = await apiPost(t.server, '/sites').set('Cookie', admin.cookie).send({ name: unitName('Site') }).expect(400);
      expect(problemOf(missing).errors?.map((e) => e.field)).toEqual(['timezone']);
      const id = await createUnit(t.server, admin.cookie, 'sites', {});
      const invalid = await apiPatch(t.server, `/sites/${id}`).set('Cookie', admin.cookie).send({ timezone: 'Nowhere/City' }).expect(400);
      expect(problemOf(invalid).errors?.map((e) => e.field)).toEqual(['timezone']);
      const site = bodyOf<Site>(await apiGet(t.server, `/sites/${id}`).set('Cookie', admin.cookie).expect(200));
      expect(site.timezone).toBe('Asia/Kolkata');
    });

    it('keeps names unique within the legal entity, and among sites without one', async () => {
      const [first, second] = [
        await createUnit(t.server, admin.cookie, 'legal-entities', {}),
        await createUnit(t.server, admin.cookie, 'legal-entities', {}),
      ];
      const name = unitName('Depot');
      await createUnit(t.server, admin.cookie, 'sites', { name, legalEntityId: first });
      await apiPost(t.server, '/sites').set('Cookie', admin.cookie).send({ name: name.toLowerCase(), timezone: 'UTC', legalEntityId: first }).expect(409);
      await createUnit(t.server, admin.cookie, 'sites', { name, legalEntityId: second });

      const loose = unitName('Loose depot');
      await createUnit(t.server, admin.cookie, 'sites', { name: loose });
      await apiPost(t.server, '/sites').set('Cookie', admin.cookie).send({ name: loose, timezone: 'UTC' }).expect(409);
    });

    it('checks the name in the new legal entity when a site moves, and audits the move', async () => {
      const [from, to] = [
        await createUnit(t.server, admin.cookie, 'legal-entities', {}),
        await createUnit(t.server, admin.cookie, 'legal-entities', {}),
      ];
      const name = unitName('Moving depot');
      const site = await createUnit(t.server, admin.cookie, 'sites', { name, legalEntityId: from });
      const clash = await createUnit(t.server, admin.cookie, 'sites', { name, legalEntityId: to });
      await apiPatch(t.server, `/sites/${site}`).set('Cookie', admin.cookie).send({ legalEntityId: to }).expect(409);
      await apiDelete(t.server, `/sites/${clash}`).set('Cookie', admin.cookie).expect(204);
      await apiPatch(t.server, `/sites/${site}`).set('Cookie', admin.cookie).send({ legalEntityId: to }).expect(200);

      const updated = (await audits(site)).filter((r) => r.action === 'site.updated');
      expect(updated).toHaveLength(1);
      expect(updated[0].before).toMatchObject({ legalEntityId: from });
      expect(updated[0].after).toMatchObject({ legalEntityId: to });
    });

    it('rejects a legal entity that does not exist or was deactivated', async () => {
      const unknown = await apiPost(t.server, '/sites')
        .set('Cookie', admin.cookie)
        .send({ name: unitName('Site'), timezone: 'UTC', legalEntityId: '00000000-0000-4000-8000-000000000000' })
        .expect(400);
      expect(problemOf(unknown).errors).toEqual([{ field: 'legalEntityId', messages: ['The legal entity does not exist.'] }]);
      const gone = await createUnit(t.server, admin.cookie, 'legal-entities', {});
      await apiDelete(t.server, `/legal-entities/${gone}`).set('Cookie', admin.cookie).expect(204);
      await apiPost(t.server, '/sites').set('Cookie', admin.cookie).send({ name: unitName('Site'), timezone: 'UTC', legalEntityId: gone }).expect(400);
    });
  });

  describe('departments and teams', () => {
    it('keeps department names unique within the parent', async () => {
      const name = unitName('Operations');
      const root = await createUnit(t.server, admin.cookie, 'departments', { name });
      await apiPost(t.server, '/departments').set('Cookie', admin.cookie).send({ name }).expect(409);
      const child = await createUnit(t.server, admin.cookie, 'departments', { name, parentId: root });
      await apiPost(t.server, '/departments').set('Cookie', admin.cookie).send({ name, parentId: root }).expect(409);
      const department = bodyOf<{ parentId: string }>(await apiGet(t.server, `/departments/${child}`).set('Cookie', admin.cookie).expect(200));
      expect(department.parentId).toBe(root);
    });

    it('keeps team names unique within the department', async () => {
      const [first, second] = [
        await createUnit(t.server, admin.cookie, 'departments', {}),
        await createUnit(t.server, admin.cookie, 'departments', {}),
      ];
      const name = unitName('Inbound');
      await createUnit(t.server, admin.cookie, 'teams', { name, departmentId: first });
      await apiPost(t.server, '/teams').set('Cookie', admin.cookie).send({ name, departmentId: first }).expect(409);
      await createUnit(t.server, admin.cookie, 'teams', { name, departmentId: second });
    });

    it('lets a name be reused once the unit holding it is deactivated', async () => {
      const name = unitName('Reused');
      const first = await createUnit(t.server, admin.cookie, 'teams', { name });
      await apiDelete(t.server, `/teams/${first}`).set('Cookie', admin.cookie).expect(204);
      const second = await createUnit(t.server, admin.cookie, 'teams', { name });
      expect(second).not.toBe(first);
    });

    it('accepts only an active user in the tenant as team manager', async () => {
      const active = await seedUser(owner, tenant.id);
      const invited = await seedUser(owner, tenant.id, { status: 'INVITED' });
      const deactivated = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      for (const managerId of [invited.id, deactivated.id, '00000000-0000-4000-8000-000000000000']) {
        const response = await apiPost(t.server, '/teams').set('Cookie', admin.cookie).send({ name: unitName('Team'), managerId }).expect(400);
        expect(problemOf(response).errors).toEqual([{ field: 'managerId', messages: ['Choose an active user in this tenant.'] }]);
      }
      const team = await createUnit(t.server, admin.cookie, 'teams', { managerId: active.id });
      await apiPatch(t.server, `/teams/${team}`).set('Cookie', admin.cookie).send({ managerId: invited.id }).expect(400);
      const cleared = await apiPatch(t.server, `/teams/${team}`).set('Cookie', admin.cookie).send({ managerId: null }).expect(200);
      expect(bodyOf<{ managerId: string | null }>(cleared).managerId).toBeNull();
      const malformed = await apiPatch(t.server, `/teams/${team}`).set('Cookie', admin.cookie).send({ managerId: 'not-a-uuid' }).expect(400);
      expect(problemOf(malformed).errors?.map((e) => e.field)).toEqual(['managerId']);
    });
  });

  describe('lists', () => {
    it('pages through results in name order with nextCursor', async () => {
      const departmentId = await createUnit(t.server, admin.cookie, 'departments', {});
      const names = ['Echo', 'Alpha', 'Delta', 'Charlie', 'Bravo'].map((n) => `${n} ${departmentId.slice(0, 4)}`);
      for (const name of names) {
        await createUnit(t.server, admin.cookie, 'teams', { name, departmentId });
      }
      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        const query: string = `/teams?departmentId=${departmentId}&limit=2${cursor ? `&cursor=${cursor}` : ''}`;
        const page = bodyOf<{ items: { name: string }[]; nextCursor: string | null }>(
          await apiGet(t.server, query).set('Cookie', admin.cookie).expect(200),
        );
        pages.push(page.items.map((i) => i.name));
        cursor = page.nextCursor;
      } while (cursor);
      expect(pages).toEqual([[names[1], names[4]], [names[3], names[2]], [names[0]]]);
      expect(await listAll(t.server, admin.cookie, `/teams?departmentId=${departmentId}`)).toHaveLength(5);
    });

    it('rejects a bad limit or cursor', async () => {
      for (const query of ['limit=0', 'limit=101', 'limit=abc', 'cursor=not-a-cursor', 'sort=name']) {
        const response = await apiGet(t.server, `/sites?${query}`).set('Cookie', admin.cookie).expect(400);
        expect(problemOf(response).type).toBe(problemType('validation-failed'));
      }
    });

    it('leaves deactivated units out of lists and answers 404 for them', async () => {
      const id = await createUnit(t.server, admin.cookie, 'departments', {});
      await apiDelete(t.server, `/departments/${id}`).set('Cookie', admin.cookie).expect(204);
      await apiGet(t.server, `/departments/${id}`).set('Cookie', admin.cookie).expect(404);
      await apiPatch(t.server, `/departments/${id}`).set('Cookie', admin.cookie).send({ name: 'Back' }).expect(404);
      await apiDelete(t.server, `/departments/${id}`).set('Cookie', admin.cookie).expect(404);
      const listed = await listAll<{ id: string }>(t.server, admin.cookie, '/departments');
      expect(listed.map((d) => d.id)).not.toContain(id);
      const row = await runInTenant(owner, tenant.id, (tx) => tx.department.findUniqueOrThrow({ where: { id } }));
      expect(row.deletedAt).toBeInstanceOf(Date);
    });
  });

  describe('org tree', () => {
    it('nests sites under legal entities and subdepartments and teams under departments', async () => {
      const entity = await createUnit(t.server, admin.cookie, 'legal-entities', {});
      const site = await createUnit(t.server, admin.cookie, 'sites', { legalEntityId: entity });
      const looseSite = await createUnit(t.server, admin.cookie, 'sites', {});
      const root = await createUnit(t.server, admin.cookie, 'departments', {});
      const child = await createUnit(t.server, admin.cookie, 'departments', { parentId: root });
      const team = await createUnit(t.server, admin.cookie, 'teams', { departmentId: child });
      const looseTeam = await createUnit(t.server, admin.cookie, 'teams', {});

      type Node = { id: string; departments: Node[]; teams: { id: string }[] };
      const tree = bodyOf<{
        legalEntities: { id: string; sites: { id: string }[] }[];
        sites: { id: string }[];
        departments: Node[];
        teams: { id: string }[];
      }>(await apiGet(t.server, '/org-tree').set('Cookie', admin.cookie).expect(200));

      expect(tree.legalEntities.find((e) => e.id === entity)?.sites.map((s) => s.id)).toEqual([site]);
      expect(tree.sites.map((s) => s.id)).toContain(looseSite);
      const rootNode = tree.departments.find((d) => d.id === root)!;
      expect(rootNode.departments.map((d) => d.id)).toEqual([child]);
      expect(rootNode.departments[0].teams.map((tm) => tm.id)).toEqual([team]);
      expect(tree.departments.map((d) => d.id)).not.toContain(child);
      expect(tree.teams.map((tm) => tm.id)).toContain(looseTeam);
    });
  });
});
