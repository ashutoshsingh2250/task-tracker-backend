import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MAX_DEPARTMENT_DEPTH } from '../../src/org/org-common.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { createUnit, problemType } from '../support/org-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiPatch, apiPost, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

const CYCLE = 'A department cannot be moved under itself or one of its subdepartments.';
const TOO_DEEP = `Departments can be nested at most ${MAX_DEPARTMENT_DEPTH} levels deep.`;

describe('Department hierarchy: cycles and depth', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let cookie: string;

  /** A chain of departments, each under the previous one. Returns their ids, top first. */
  async function chain(length: number, under: string | null = null): Promise<string[]> {
    const ids: string[] = [];
    let parentId = under;
    for (let i = 0; i < length; i++) {
      parentId = await createUnit(t.server, cookie, 'departments', { parentId });
      ids.push(parentId);
    }
    return ids;
  }

  const move = (id: string, parentId: string | null) =>
    apiPatch(t.server, `/departments/${id}`).set('Cookie', cookie).send({ parentId });

  const parentOf = (id: string) =>
    runInTenant(owner, tenant.id, async (tx) => (await tx.department.findUniqueOrThrow({ where: { id } })).parentId);

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    cookie = (await seedSignedInUser(owner, t.server, tenant, 'HR_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it(`allows ${MAX_DEPARTMENT_DEPTH} levels and rejects a department below them`, async () => {
    const ids = await chain(MAX_DEPARTMENT_DEPTH);
    const response = await apiPost(t.server, '/departments').set('Cookie', cookie).send({ name: 'Too deep', parentId: ids.at(-1) }).expect(400);
    expect(problemOf(response)).toMatchObject({
      type: problemType('validation-failed'),
      errors: [{ field: 'parentId', messages: [TOO_DEEP] }],
    });
  });

  it('rejects moving a department under itself', async () => {
    const [id] = await chain(1);
    const response = await move(id, id).expect(400);
    expect(problemOf(response).errors).toEqual([{ field: 'parentId', messages: [CYCLE] }]);
  });

  it('rejects moving a department under one of its descendants', async () => {
    const [top, middle, bottom] = await chain(3);
    for (const target of [middle, bottom]) {
      const response = await move(top, target).expect(400);
      expect(problemOf(response).errors).toEqual([{ field: 'parentId', messages: [CYCLE] }]);
    }
    expect(await parentOf(top)).toBeNull();
  });

  it('counts the moved subtree toward the depth limit', async () => {
    const target = await chain(3);
    const [subtreeTop] = await chain(3);
    // 3 levels above plus a 3-level subtree is 6.
    const response = await move(subtreeTop, target[2]).expect(400);
    expect(problemOf(response).errors).toEqual([{ field: 'parentId', messages: [TOO_DEEP] }]);
    // Under the second level it is exactly 5.
    await move(subtreeTop, target[1]).expect(200);
    expect(await parentOf(subtreeTop)).toBe(target[1]);
  });

  it('moves a department to the top level and audits the old and new parent', async () => {
    const [top, child] = await chain(2);
    await move(child, null).expect(200);
    expect(await parentOf(child)).toBeNull();
    const audit = await runInTenant(owner, tenant.id, (tx) =>
      tx.auditLog.findFirstOrThrow({ where: { entityId: child, action: 'department.updated' } }),
    );
    expect(audit.before).toMatchObject({ parentId: top });
    expect(audit.after).toMatchObject({ parentId: null });
  });

  it('rejects a parent that does not exist', async () => {
    const [id] = await chain(1);
    const response = await move(id, '00000000-0000-4000-8000-000000000000').expect(400);
    expect(problemOf(response).errors).toEqual([{ field: 'parentId', messages: ['The parent department does not exist.'] }]);
  });

  it('lets only one of two concurrent moves that would form a cycle succeed', async () => {
    const [a] = await chain(1);
    const [b] = await chain(1);
    const results = await Promise.all([move(a, b), move(b, a)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    const parents = [await parentOf(a), await parentOf(b)];
    expect(parents.filter((p) => p !== null)).toHaveLength(1);
  });

  /** Departments of the tenant that reach themselves by following parentId, and the deepest level. */
  const treeShape = () =>
    runInTenant(owner, tenant.id, async (tx) => {
      const [row] = await tx.$queryRaw<{ cyclic: number; depth: number }[]>`
        WITH RECURSIVE up AS (
          SELECT d.id AS start, d."parentId" AS next, 1 AS level, ARRAY[d.id] AS seen, false AS cycle
          FROM departments d WHERE d."deletedAt" IS NULL
          UNION ALL
          SELECT up.start, p."parentId", up.level + 1, up.seen || p.id, p.id = ANY(up.seen)
          FROM up JOIN departments p ON p.id = up.next
          WHERE NOT up.cycle
        )
        SELECT count(DISTINCT start) FILTER (WHERE cycle)::int AS cyclic,
               max(level) FILTER (WHERE NOT cycle)::int AS depth
        FROM up`;
      return row;
    });

  it('never forms a cycle when three departments are moved under each other at the same time', async () => {
    for (let round = 0; round < 5; round++) {
      const [a] = await chain(1);
      const [b] = await chain(1);
      const [c] = await chain(1);
      const results = await Promise.all([move(a, b), move(b, c), move(c, a)]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([200, 200, 400]);
      for (const rejected of results.filter((r) => r.status === 400)) {
        expect(problemOf(rejected).errors).toEqual([{ field: 'parentId', messages: [CYCLE] }]);
      }
    }
    expect((await treeShape()).cyclic).toBe(0);
  });

  it('never exceeds the depth limit when two moves that are each allowed run at the same time', async () => {
    for (let round = 0; round < 5; round++) {
      // Each move alone gives 4 levels; together they would give 6.
      const [, z2] = await chain(2);
      const [a1, a2] = await chain(2);
      const [x] = await chain(2);
      const results = await Promise.all([move(x, a2), move(a1, z2)]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
      for (const rejected of results.filter((r) => r.status === 400)) {
        expect(problemOf(rejected).errors).toEqual([{ field: 'parentId', messages: [TOO_DEEP] }]);
      }
    }
    const shape = await treeShape();
    expect(shape.cyclic).toBe(0);
    expect(shape.depth).toBeLessThanOrEqual(MAX_DEPARTMENT_DEPTH);
  }, 15_000); // five rounds of six creates and two serialized moves

  it('refuses a direct self-parent in the database as well', async () => {
    const [id] = await chain(1);
    await expect(
      runInTenant(owner, tenant.id, (tx) => tx.department.update({ where: { id }, data: { parentId: id } })),
    ).rejects.toThrow(/departments_parent_not_self_check/);
  });
});
