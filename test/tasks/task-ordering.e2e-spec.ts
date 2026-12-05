import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { MIN_SORT_KEY_GAP, SORT_KEY_STEP } from '../../src/tasks/task-rules.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { columnOrder, createTask, type Page, type TaskBody, taskTitle } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

/** A seeded pseudo-random sequence, so a failing run can be repeated. */
function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
}

describe('Kanban ordering', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  const versions = new Map<string, number>();

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = (await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN')).cookie;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  async function lane(): Promise<string> {
    const response = await apiPost(t.server, '/task-statuses').set('Cookie', admin).send({ name: taskTitle('Lane'), category: 'IN_PROGRESS' }).expect(201);
    return bodyOf<{ id: string }>(response).id;
  }

  async function fill(statusId: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const task = await createTask(t.server, admin, { statusId });
      versions.set(task.id, task.version);
      ids.push(task.id);
    }
    return ids;
  }

  function move(taskId: string, statusId: string, afterTaskId: string | null) {
    return apiPost(t.server, `/tasks/${taskId}/move`).set('Cookie', admin).send({ statusId, afterTaskId, version: versions.get(taskId) });
  }

  async function moveOk(taskId: string, statusId: string, afterTaskId: string | null): Promise<void> {
    const response = await move(taskId, statusId, afterTaskId);
    if (response.status !== 200) {
      throw new Error(`move returned ${response.status}: ${JSON.stringify(response.body)}`);
    }
    versions.set(taskId, bodyOf<TaskBody>(response).version);
  }

  async function boardOrder(statusId: string): Promise<string[]> {
    const page = bodyOf<Page<TaskBody>>(await apiGet(t.server, `/tasks/board/${statusId}?limit=100`).set('Cookie', admin).expect(200));
    expect(page.nextCursor).toBeNull();
    return page.items.map((task) => task.id);
  }

  /** The column's keys are distinct, positive, increasing, and the board shows the same order. */
  async function expectSound(statusId: string, expected?: string[]): Promise<string[]> {
    const rows = await columnOrder(owner, tenant.id, statusId);
    const keys = rows.map((row) => row.sortOrder);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((key) => key > 0)).toBe(true);
    for (let index = 1; index < keys.length; index += 1) {
      expect(keys[index] - keys[index - 1]).toBeGreaterThanOrEqual(MIN_SORT_KEY_GAP);
    }
    const order = rows.map((row) => row.id);
    expect(await boardOrder(statusId)).toEqual(order);
    if (expected) {
      expect(order).toEqual(expected);
    }
    return order;
  }

  function place(model: string[], taskId: string, afterTaskId: string | null): void {
    const from = model.indexOf(taskId);
    if (from >= 0) {
      model.splice(from, 1);
    }
    model.splice(afterTaskId === null ? 0 : model.indexOf(afterTaskId) + 1, 0, taskId);
  }

  it('appends new tasks STEP apart and places a move between its neighbours', async () => {
    const statusId = await lane();
    const [a, b, c] = await fill(statusId, 3);
    expect((await columnOrder(owner, tenant.id, statusId)).map((row) => row.sortOrder)).toEqual([SORT_KEY_STEP, 2 * SORT_KEY_STEP, 3 * SORT_KEY_STEP]);
    await moveOk(c, statusId, a);
    await expectSound(statusId, [a, c, b]);
    await moveOk(b, statusId, null);
    await expectSound(statusId, [b, a, c]);
    expect((await columnOrder(owner, tenant.id, statusId)).map((row) => row.sortOrder)).toEqual([SORT_KEY_STEP / 2, SORT_KEY_STEP, 1.5 * SORT_KEY_STEP]);
  });

  it('refuses a neighbour that is the task itself, outside the target column, archived, or hidden', async () => {
    const statusId = await lane();
    const other = await lane();
    const [a, b] = await fill(statusId, 2);
    const [elsewhere] = await fill(other, 1);
    const fields = (response: Parameters<typeof problemOf>[0]) => problemOf(response).errors?.map((e) => e.field);
    expect(fields(await move(a, statusId, a).expect(400))).toEqual(['afterTaskId']);
    expect(fields(await move(a, statusId, elsewhere).expect(400))).toEqual(['afterTaskId']);
    expect(fields(await move(a, statusId, '00000000-0000-4000-8000-000000000000').expect(400))).toEqual(['afterTaskId']);
    expect(fields(await move(a, '00000000-0000-4000-8000-000000000000', null).expect(400))).toEqual(['statusId']);

    const archived = await createTask(t.server, admin, { statusId });
    await apiDelete(t.server, `/tasks/${archived.id}?version=1`).set('Cookie', admin).expect(200);
    expect(fields(await move(a, statusId, archived.id).expect(400))).toEqual(['afterTaskId']);

    const { cookie: employee } = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const mine = await createTask(t.server, employee, { statusId });
    const employeeMove = (afterTaskId: string | null) => apiPost(t.server, `/tasks/${mine.id}/move`).set('Cookie', employee).send({ statusId, afterTaskId, version: mine.version });
    expect(fields(await employeeMove(b).expect(400))).toEqual(['afterTaskId']);
    await employeeMove(null).expect(200);
  });

  it('keeps a sound order through heavy reordering, including rebalances when keys get too close', async () => {
    const left = await lane();
    const right = await lane();
    const leftModel = await fill(left, 10);
    const rightModel = await fill(right, 6);

    // The same slot over and over halves the gap each time, until the column must be renumbered (about 31 halvings from STEP).
    const [anchor, x, y] = leftModel;
    for (let round = 0; round < 34; round += 1) {
      const mover = round % 2 === 0 ? x : y;
      await moveOk(mover, left, anchor);
      place(leftModel, mover, anchor);
    }
    await expectSound(left, leftModel);

    // The same at the top of the column.
    for (let round = 0; round < 34; round += 1) {
      const mover = leftModel[leftModel.length - 1 - (round % 2)];
      await moveOk(mover, left, null);
      place(leftModel, mover, null);
    }
    await expectSound(left, leftModel);

    const next = random(20261207);
    for (let step = 0; step < 40; step += 1) {
      const fromLeft = next() < 0.5 ? leftModel.length > 1 : rightModel.length === 0;
      const source = fromLeft ? leftModel : rightModel;
      const taskId = source[Math.floor(next() * source.length)];
      const toLeft = next() < 0.5;
      const target = toLeft ? leftModel : rightModel;
      const candidates = target.filter((id) => id !== taskId);
      const afterTaskId = candidates.length === 0 || next() < 0.15 ? null : candidates[Math.floor(next() * candidates.length)];
      await moveOk(taskId, toLeft ? left : right, afterTaskId);
      source.splice(source.indexOf(taskId), 1);
      place(target, taskId, afterTaskId);
    }
    await expectSound(left, leftModel);
    await expectSound(right, rightModel);
  }, 120_000);

  it('keeps a sound order under concurrent moves in one column, including concurrent rebalances', async () => {
    const statusId = await lane();
    const ids = await fill(statusId, 12);
    const next = random(42);
    for (let round = 0; round < 8; round += 1) {
      const movers = [...ids].sort(() => next() - 0.5).slice(0, 6);
      const responses = await Promise.all(
        movers.map((taskId) => {
          const others = ids.filter((id) => !movers.includes(id));
          return move(taskId, statusId, next() < 0.2 ? null : others[Math.floor(next() * others.length)]);
        }),
      );
      expect(responses.map((r) => r.status)).toEqual(movers.map(() => 200));
      responses.forEach((response, index) => versions.set(movers[index], bodyOf<TaskBody>(response).version));
      const order = await expectSound(statusId);
      expect([...order].sort()).toEqual([...ids].sort());
    }

    // Everyone into the same slot at once: the column lock serializes them, and the rebalances do not collide.
    const [anchor, ...rest] = ids;
    const movers = rest.slice(0, 5);
    for (let round = 0; round < 12; round += 1) {
      const responses = await Promise.all(movers.map((taskId) => move(taskId, statusId, anchor)));
      expect(responses.map((r) => r.status)).toEqual(movers.map(() => 200));
      responses.forEach((response, index) => versions.set(movers[index], bodyOf<TaskBody>(response).version));
    }
    const order = await expectSound(statusId);
    const at = order.indexOf(anchor);
    expect([...order.slice(at + 1, at + 1 + movers.length)].sort()).toEqual([...movers].sort());
    expect([...order].sort()).toEqual([...ids].sort());
  }, 120_000);

  it('keeps both columns sound when tasks move between them in both directions at once', async () => {
    const left = await lane();
    const right = await lane();
    const leftIds = await fill(left, 8);
    const rightIds = await fill(right, 8);
    for (let round = 0; round < 4; round += 1) {
      const leftOrder = (await columnOrder(owner, tenant.id, left)).map((row) => row.id);
      const rightOrder = (await columnOrder(owner, tenant.id, right)).map((row) => row.id);
      const toRight = leftOrder.slice(0, 3);
      const toLeft = rightOrder.slice(0, 3);
      const responses = await Promise.all([
        ...toRight.map((taskId) => move(taskId, right, rightOrder[rightOrder.length - 1])),
        ...toLeft.map((taskId) => move(taskId, left, leftOrder[leftOrder.length - 1])),
      ]);
      expect(responses.map((r) => r.status)).toEqual(responses.map(() => 200));
      [...toRight, ...toLeft].forEach((taskId, index) => versions.set(taskId, bodyOf<TaskBody>(responses[index]).version));
      await expectSound(left);
      await expectSound(right);
    }
    const all = [...(await columnOrder(owner, tenant.id, left)), ...(await columnOrder(owner, tenant.id, right))].map((row) => row.id).sort();
    expect(all).toEqual([...leftIds, ...rightIds].sort());
  }, 60_000);

  it('puts a task at the end of a column on a status change, a create, or a restore', async () => {
    const left = await lane();
    const right = await lane();
    const [a, b] = await fill(left, 2);
    const rightIds = await fill(right, 2);
    const patched = bodyOf<TaskBody>(await apiPatch(t.server, `/tasks/${a}`).set('Cookie', admin).send({ version: versions.get(a), statusId: right }).expect(200));
    expect(patched.status.id).toBe(right);
    await expectSound(right, [...rightIds, a]);
    await expectSound(left, [b]);

    const archived = bodyOf<TaskBody>(await apiDelete(t.server, `/tasks/${rightIds[0]}?version=${versions.get(rightIds[0])}`).set('Cookie', admin).expect(200));
    await expectSound(right, [rightIds[1], a]);
    const created = await createTask(t.server, admin, { statusId: right });
    await apiPost(t.server, `/tasks/${rightIds[0]}/restore`).set('Cookie', admin).send({ version: archived.version }).expect(200);
    await expectSound(right, [rightIds[1], a, created.id, rightIds[0]]);
  });
});
