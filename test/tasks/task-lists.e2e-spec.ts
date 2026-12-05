import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { allPages, createTask, type Page, statusIds, type TaskBody, taskTitle } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Person {
  id: string;
  cookie: string;
}

interface BoardBody {
  columns: { status: { id: string; category: string }; items: TaskBody[]; nextCursor: string | null }[];
}

const PRIORITY_RANK: Record<string, number> = { LOW: 0, MEDIUM: 1, HIGH: 2, URGENT: 3 };

describe('Task lists and board', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let status: Awaited<ReturnType<typeof statusIds>>;

  async function person(role: 'TENANT_ADMIN' | 'EMPLOYEE'): Promise<Person> {
    const seeded = await seedSignedInUser(owner, t.server, tenant, role, role === 'EMPLOYEE' ? 'SELF' : 'TENANT');
    return { id: seeded.user.id, cookie: seeded.cookie };
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    status = await statusIds(t.server, (await person('TENANT_ADMIN')).cookie);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  const list = (who: Person, path: string) => allPages<TaskBody>(t.server, who.cookie, path);
  const idSet = (tasks: { id: string }[]) => tasks.map((task) => task.id).sort();
  const fieldsOf = (response: Parameters<typeof problemOf>[0]) => problemOf(response).errors?.map((e) => e.field);

  it('filters by status, category, assignee, creator, priority, due range, overdue, parent, watching, and archived state', async () => {
    const creator = await person('TENANT_ADMIN');
    const assignee = await person('EMPLOYEE');
    const low = await createTask(t.server, creator.cookie, { priority: 'LOW', assigneeId: assignee.id, dueAt: '2040-01-10T00:00:00Z' });
    const high = await createTask(t.server, creator.cookie, { priority: 'HIGH', statusId: status.IN_PROGRESS, dueAt: '2040-01-20T00:00:00Z' });
    const done = await createTask(t.server, creator.cookie, { priority: 'URGENT', statusId: status.DONE, assigneeId: assignee.id, dueAt: '2020-01-01T00:00:00Z' });
    const late = await createTask(t.server, creator.cookie, { dueAt: '2020-01-01T00:00:00Z' });
    const sub = await createTask(t.server, creator.cookie, { parentId: low.id });
    const gone = await createTask(t.server, creator.cookie);
    await apiDelete(t.server, `/tasks/${gone.id}?version=1`).set('Cookie', creator.cookie).expect(200);
    await apiDelete(t.server, `/tasks/${high.id}/watchers/${creator.id}`).set('Cookie', creator.cookie).expect(204);

    const mine = (query: string) => list(creator, `/tasks?limit=2&creatorId=${creator.id}${query ? `&${query}` : ''}`).then(idSet);
    const live = [low, high, done, late, sub];
    expect(await mine('')).toEqual(idSet(live));
    expect(await mine(`statusId=${status.IN_PROGRESS}`)).toEqual(idSet([high]));
    expect(await mine('category=DONE')).toEqual(idSet([done]));
    expect(await mine('category=TODO')).toEqual(idSet([low, late, sub]));
    expect(await mine(`assigneeId=${assignee.id}`)).toEqual(idSet([low, done]));
    expect(await mine('priority=HIGH')).toEqual(idSet([high]));
    expect(await mine('dueFrom=2040-01-01T00:00:00Z&dueTo=2040-01-15T00:00:00Z')).toEqual(idSet([low]));
    expect(await mine('dueFrom=2040-01-10T00:00:00Z')).toEqual(idSet([low, high]));
    expect(await mine('overdue=true')).toEqual(idSet([late]));
    expect(await mine('overdue=false')).toEqual(idSet([low, high, done, sub]));
    expect(await mine('hasParent=true')).toEqual(idSet([sub]));
    expect(await mine('hasParent=false')).toEqual(idSet([low, high, done, late]));
    expect(await mine(`parentId=${low.id}`)).toEqual(idSet([sub]));
    expect(await mine('watching=false')).toEqual(idSet([high]));
    expect(await mine('watching=true')).toEqual(idSet([low, done, late, sub]));
    expect(await mine('category=TODO&hasParent=false')).toEqual(idSet([low, late]));
    expect(await mine('archived=only')).toEqual(idSet([gone]));
    expect(await mine('archived=include')).toEqual(idSet([...live, gone]));
    const archived = await list(creator, `/tasks?creatorId=${creator.id}&archived=only`);
    expect(archived[0].archivedAt).toBe(t.clock.now().toISOString());
    expect((await list(creator, `/tasks?creatorId=${creator.id}&overdue=true`))[0].overdue).toBe(true);
    expect(await list(creator, `/tasks?creatorId=${assignee.id}`)).toEqual([]);

    const bad = (query: string) => apiGet(t.server, `/tasks?${query}`).set('Cookie', creator.cookie).expect(400);
    expect(fieldsOf(await bad('dueFrom=2040-01-15T00:00:00Z&dueTo=2040-01-01T00:00:00Z'))).toEqual(['dueTo']);
    expect(fieldsOf(await bad('priority=BOGUS'))).toEqual(['priority']);
    expect(fieldsOf(await bad('overdue=yes'))).toEqual(['overdue']);
    expect(fieldsOf(await bad('dueFrom=2040-01-01'))).toEqual(['dueFrom']);
    expect(fieldsOf(await bad('statusId=nope'))).toEqual(['statusId']);
    expect(fieldsOf(await bad('archived=all'))).toEqual(['archived']);

    // The assignee sees only what they may: their two tasks, not the creator's others.
    expect(await list(assignee, `/tasks?creatorId=${creator.id}`).then(idSet)).toEqual(idSet([low, done]));
    expect(await list(assignee, '/tasks/mine').then(idSet)).toEqual(idSet([low, done]));
    expect(await list(assignee, '/tasks/mine?category=DONE').then(idSet)).toEqual(idSet([done]));
    expect(await list(creator, '/tasks/mine')).toEqual([]);
    expect(fieldsOf(await apiGet(t.server, `/tasks/mine?assigneeId=${creator.id}`).set('Cookie', assignee.cookie).expect(400))).toEqual(['assigneeId']);
  }, 60_000);

  it('searches titles as plain text, with %, _, and \\ matched literally and ignoring case', async () => {
    const creator = await person('TENANT_ADMIN');
    const titles = ['Fill 50% of racks', 'Fill 50 of racks', 'Check under_score bin', 'Check underXscore bin', 'Label back\\slash shelf', 'Label backslash shelf'];
    const tasks = new Map<string, string>();
    for (const title of titles) {
      tasks.set(title, (await createTask(t.server, creator.cookie, { title })).id);
    }
    const search = (q: string) => list(creator, `/tasks?creatorId=${creator.id}&q=${encodeURIComponent(q)}`).then((found) => found.map((task) => task.title).sort());
    expect(await search('%')).toEqual(['Fill 50% of racks']);
    expect(await search('50%')).toEqual(['Fill 50% of racks']);
    expect(await search('_')).toEqual(['Check under_score bin']);
    expect(await search('UNDER_SCORE')).toEqual(['Check under_score bin']);
    expect(await search('\\')).toEqual(['Label back\\slash shelf']);
    expect(await search('fill 50')).toEqual(['Fill 50 of racks', 'Fill 50% of racks']);
    expect(await search('  racks  ')).toEqual(['Fill 50 of racks', 'Fill 50% of racks']);
    expect(await search('   ')).toEqual([...titles].sort());
    expect(await search("'; DROP TABLE tasks; --")).toEqual([]);
    expect(await search('a'.repeat(100))).toEqual([]);
    expect(fieldsOf(await apiGet(t.server, `/tasks?q=${'a'.repeat(101)}`).set('Cookie', creator.cookie).expect(400))).toEqual(['q']);
    const board = bodyOf<BoardBody>(await apiGet(t.server, `/tasks/board?creatorId=${creator.id}&q=${encodeURIComponent('_')}`).set('Cookie', creator.cookie).expect(200));
    expect(board.columns.flatMap((column) => column.items.map((task) => task.id))).toEqual([tasks.get('Check under_score bin')]);
  });

  it('sorts with a stable tie-break and pages without duplicates or gaps, even while tasks are added', async () => {
    const creator = await person('TENANT_ADMIN');
    const specs = [
      { priority: 'HIGH', dueAt: '2040-03-01T00:00:00Z' },
      { priority: 'LOW' },
      { priority: 'HIGH', dueAt: '2040-01-01T00:00:00Z' },
      { priority: 'URGENT', dueAt: '2040-01-01T00:00:00Z' },
      { priority: 'LOW', dueAt: '2040-02-01T00:00:00Z' },
      { priority: 'HIGH' },
      { priority: 'MEDIUM', dueAt: '2040-01-01T00:00:00Z' },
      { priority: 'LOW' },
    ];
    const created: TaskBody[] = [];
    for (const [index, spec] of specs.entries()) {
      if (index % 3 === 0) {
        t.clock.advance(1000);
      }
      created.push(await createTask(t.server, creator.cookie, spec));
    }
    const byId = (a: TaskBody, b: TaskBody) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const time = (value: string) => new Date(value).getTime();
    const ascending: Record<string, (a: TaskBody, b: TaskBody) => number> = {
      createdAt: (a, b) => time(a.createdAt) - time(b.createdAt) || byId(a, b),
      priority: (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || byId(a, b),
      dueAt: (a, b) => time(a.dueAt!) - time(b.dueAt!) || byId(a, b),
    };
    const expected = (sort: string): string[] => {
      const key = sort.replace('-', '');
      const sign = sort.startsWith('-') ? -1 : 1;
      if (key !== 'dueAt') {
        return [...created].sort((a, b) => sign * ascending[key](a, b)).map((task) => task.id);
      }
      const dated = created.filter((task) => task.dueAt !== null).sort((a, b) => sign * ascending.dueAt(a, b));
      const undated = created.filter((task) => task.dueAt === null).sort((a, b) => sign * byId(a, b));
      return [...dated, ...undated].map((task) => task.id);
    };
    for (const sort of ['createdAt', '-createdAt', 'priority', '-priority', 'dueAt', '-dueAt']) {
      for (const limit of [2, 8]) {
        const found = await list(creator, `/tasks?creatorId=${creator.id}&sort=${sort}&limit=${limit}`);
        expect(found.map((task) => task.id), `${sort} by ${limit}`).toEqual(expected(sort));
      }
    }
    expect((await list(creator, `/tasks?creatorId=${creator.id}`)).map((task) => task.id)).toEqual(expected('-createdAt'));

    const path = `/tasks?creatorId=${creator.id}&limit=3`;
    const first = bodyOf<Page<TaskBody>>(await apiGet(t.server, path).set('Cookie', creator.cookie).expect(200));
    t.clock.advance(1000);
    await createTask(t.server, creator.cookie);
    const rest = await allPages<TaskBody>(t.server, creator.cookie, path, first.nextCursor);
    expect([...first.items, ...rest].map((task) => task.id)).toEqual(expected('-createdAt'));

    const priorityPage = bodyOf<Page<TaskBody>>(await apiGet(t.server, `${path}&sort=priority`).set('Cookie', creator.cookie).expect(200));
    const mismatched = await apiGet(t.server, `${path}&sort=-createdAt&cursor=${encodeURIComponent(priorityPage.nextCursor!)}`).set('Cookie', creator.cookie).expect(400);
    expect(fieldsOf(mismatched)).toEqual(['cursor']);
    for (const cursor of ['garbage', Buffer.from('["priority","NOPE","00000000-0000-0000-0000-000000000000"]').toString('base64url'), Buffer.from('{}').toString('base64url')]) {
      expect(fieldsOf(await apiGet(t.server, `${path}&sort=priority&cursor=${cursor}`).set('Cookie', creator.cookie).expect(400))).toEqual(['cursor']);
    }
    expect(fieldsOf(await apiGet(t.server, `${path}&sort=title`).set('Cookie', creator.cookie).expect(400))).toEqual(['sort']);
    expect(fieldsOf(await apiGet(t.server, `/tasks?limit=101`).set('Cookie', creator.cookie).expect(400))).toEqual(['limit']);
  }, 60_000);

  it('limits each board column, pages a column in board order, and shows only visible tasks', async () => {
    const creator = await person('TENANT_ADMIN');
    const employee = await person('EMPLOYEE');
    const lane = bodyOf<{ id: string }>(await apiPost(t.server, '/task-statuses').set('Cookie', creator.cookie).send({ name: taskTitle('Lane'), category: 'REVIEW' }).expect(201)).id;
    const ids: string[] = [];
    for (let index = 0; index < 23; index += 1) {
      ids.push((await createTask(t.server, creator.cookie, { statusId: lane, assigneeId: index % 5 === 0 ? employee.id : null })).id);
    }
    await apiPost(t.server, `/tasks/${ids[22]}/move`).set('Cookie', creator.cookie).send({ version: 1, statusId: lane, afterTaskId: null }).expect(200);
    const order = [ids[22], ...ids.slice(0, 22)];

    const full = bodyOf<BoardBody>(await apiGet(t.server, `/tasks/board?creatorId=${creator.id}`).set('Cookie', creator.cookie).expect(200));
    expect(full.columns.map((column) => column.status.category)).toEqual(['TODO', 'IN_PROGRESS', 'REVIEW', 'DONE', 'REVIEW']);
    const laneColumn = full.columns.find((column) => column.status.id === lane)!;
    expect(laneColumn.items.map((task) => task.id)).toEqual(order.slice(0, 20));
    expect(laneColumn.nextCursor).not.toBeNull();
    expect(full.columns.filter((column) => column.status.id !== lane).every((column) => column.items.length === 0 && column.nextCursor === null)).toBe(true);
    const small = bodyOf<BoardBody>(await apiGet(t.server, `/tasks/board?creatorId=${creator.id}&limit=4`).set('Cookie', creator.cookie).expect(200));
    const first = small.columns.find((column) => column.status.id === lane)!;
    expect(first.items.map((task) => task.id)).toEqual(order.slice(0, 4));
    const rest = await allPages<TaskBody>(t.server, creator.cookie, `/tasks/board/${lane}?creatorId=${creator.id}&limit=4`, first.nextCursor);
    expect([...first.items, ...rest].map((task) => task.id)).toEqual(order);
    expect((await allPages<TaskBody>(t.server, creator.cookie, `/tasks/board/${lane}?limit=7`)).map((task) => task.id)).toEqual(order);

    const seen = bodyOf<BoardBody>(await apiGet(t.server, '/tasks/board').set('Cookie', employee.cookie).expect(200));
    const visible = order.filter((id) => ids.indexOf(id) % 5 === 0);
    expect(seen.columns.find((column) => column.status.id === lane)!.items.map((task) => task.id)).toEqual(visible);
    expect((await allPages<TaskBody>(t.server, employee.cookie, `/tasks/board/${lane}?limit=2`)).map((task) => task.id)).toEqual(visible);

    const get = (path: string) => apiGet(t.server, path).set('Cookie', creator.cookie);
    expect(fieldsOf(await get('/tasks/board?limit=101').expect(400))).toEqual(['limit']);
    expect(fieldsOf(await get('/tasks/board?limit=0').expect(400))).toEqual(['limit']);
    expect(fieldsOf(await get(`/tasks/board/${lane}?cursor=garbage`).expect(400))).toEqual(['cursor']);
    await get('/tasks/board/00000000-0000-4000-8000-000000000000').expect(404);
    expect(fieldsOf(await get('/tasks/board/nope').expect(400))).toEqual(['statusId']);
  }, 60_000);
});
