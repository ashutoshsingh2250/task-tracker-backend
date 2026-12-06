import { DiscoveryModule } from '@nestjs/core';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { registeredRoutes } from '../support/routes.js';
import { allPages, createTask, listStatuses, statusIds, type TaskBody, taskTitle } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface BoardBody {
  columns: { status: { id: string }; items: TaskBody[] }[];
}

/** Tenant B's tasks and statuses, as seen from tenant A. */
describe('Tasks tenant isolation', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Awaited<ReturnType<typeof seedTenant>>;
  let b: Awaited<ReturnType<typeof seedTenant>>;
  let adminA: string;
  let adminB: string;
  const bIds = {} as { status: string; task: string; subtask: string; archived: string; user: string; comment: string; attachment: string };
  const tested = new Set<string>();
  const record = (method: string, path: string) => tested.add(`${method} ${path}`);
  const fieldsOf = (response: Parameters<typeof problemOf>[0]) => problemOf(response).errors?.map((e) => e.field);

  beforeAll(async () => {
    t = await createTestApp({ imports: [DiscoveryModule] });
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedTenant(owner);
    b = await seedTenant(owner);
    adminA = (await seedSignedInUser(owner, t.server, a, 'TENANT_ADMIN')).cookie;
    adminB = (await seedSignedInUser(owner, t.server, b, 'TENANT_ADMIN')).cookie;

    bIds.user = (await seedSignedInUser(owner, t.server, b, 'EMPLOYEE', 'SELF')).user.id;
    bIds.status = bodyOf<{ id: string }>(await apiPost(t.server, '/task-statuses').set('Cookie', adminB).send({ name: 'B lane', category: 'IN_PROGRESS' }).expect(201)).id;
    bIds.task = (await createTask(t.server, adminB, { title: 'B task', statusId: bIds.status, assigneeId: bIds.user })).id;
    bIds.subtask = (await createTask(t.server, adminB, { parentId: bIds.task })).id;
    bIds.archived = (await createTask(t.server, adminB)).id;
    await apiDelete(t.server, `/tasks/${bIds.archived}?version=1`).set('Cookie', adminB).expect(200);
    bIds.comment = bodyOf<{ id: string }>(await apiPost(t.server, `/tasks/${bIds.task}/comments`).set('Cookie', adminB).send({ body: 'Private tenant B comment' }).expect(201)).id;
    bIds.attachment = bodyOf<{ id: string }>(await apiPost(t.server, `/tasks/${bIds.task}/attachments/url`).set('Cookie', adminB).send({ fileName: 'private.pdf', contentType: 'application/pdf', sizeBytes: 1024 }).expect(201)).id;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it("answers 404 for tenant B's tasks on every task route, and changes nothing", async () => {
    const task = `/tasks/${bIds.task}`;
    await apiGet(t.server, task).set('Cookie', adminA).expect(404);
    await apiPatch(t.server, task).set('Cookie', adminA).send({ version: 1, title: 'Taken over' }).expect(404);
    await apiPost(t.server, `${task}/move`).set('Cookie', adminA).send({ version: 1, statusId: bIds.status, afterTaskId: null }).expect(404);
    await apiDelete(t.server, `${task}?version=1`).set('Cookie', adminA).expect(404);
    await apiPost(t.server, `/tasks/${bIds.archived}/restore`).set('Cookie', adminA).send({ version: 2 }).expect(404);
    await apiGet(t.server, `${task}/activity`).set('Cookie', adminA).expect(404);
    await apiGet(t.server, `${task}/watchers`).set('Cookie', adminA).expect(404);
    await apiPost(t.server, `${task}/watchers`).set('Cookie', adminA).send({ userId: bIds.user }).expect(404);
    await apiDelete(t.server, `${task}/watchers/${bIds.user}`).set('Cookie', adminA).expect(404);
    await apiPost(t.server, `${task}/comments`).set('Cookie', adminA).send({ body: 'cross-tenant' }).expect(404);
    await apiGet(t.server, `${task}/comments`).set('Cookie', adminA).expect(404);
    await apiPatch(t.server, `/tasks/comments/${bIds.comment}`).set('Cookie', adminA).send({ body: 'cross-tenant' }).expect(404);
    await apiDelete(t.server, `/tasks/comments/${bIds.comment}`).set('Cookie', adminA).expect(404);
    await apiPost(t.server, `${task}/attachments/url`).set('Cookie', adminA).send({ fileName: 'cross.pdf', contentType: 'application/pdf', sizeBytes: 10 }).expect(404);
    await apiGet(t.server, `${task}/attachments`).set('Cookie', adminA).expect(404);
    await apiDelete(t.server, `/tasks/attachments/${bIds.attachment}`).set('Cookie', adminA).expect(404);

    const intact = bodyOf<TaskBody>(await apiGet(t.server, task).set('Cookie', adminB).expect(200));
    expect(intact).toMatchObject({ title: 'B task', version: 1, archivedAt: null, status: { id: bIds.status } });
    expect(bodyOf<TaskBody>(await apiGet(t.server, `/tasks/${bIds.archived}`).set('Cookie', adminB).expect(200)).archivedAt).not.toBeNull();
    const watchers = await allPages<{ userId: string }>(t.server, adminB, `${task}/watchers`);
    expect(watchers.map((w) => w.userId)).toContain(bIds.user);

    record('get', '/tasks/:taskId');
    record('patch', '/tasks/:taskId');
    record('delete', '/tasks/:taskId');
    record('post', '/tasks/:taskId/move');
    record('post', '/tasks/:taskId/restore');
    record('get', '/tasks/:taskId/activity');
    record('get', '/tasks/:taskId/watchers');
    record('post', '/tasks/:taskId/watchers');
    record('delete', '/tasks/:taskId/watchers/:userId');
    record('post', '/tasks/:taskId/comments');
    record('get', '/tasks/:taskId/comments');
    record('patch', '/tasks/comments/:commentId');
    record('delete', '/tasks/comments/:commentId');
    record('post', '/tasks/:taskId/attachments/url');
    record('get', '/tasks/:taskId/attachments');
    record('delete', '/tasks/attachments/:attachmentId');
  });

  it("answers 404 for tenant B's statuses and leaves them out of A's statuses and board", async () => {
    await apiPatch(t.server, `/task-statuses/${bIds.status}`).set('Cookie', adminA).send({ name: 'Taken over' }).expect(404);
    await apiDelete(t.server, `/task-statuses/${bIds.status}`).set('Cookie', adminA).expect(404);
    await apiGet(t.server, `/tasks/board/${bIds.status}`).set('Cookie', adminA).expect(404);

    const statusesA = bodyOf<{ id: string }[]>(await apiGet(t.server, '/task-statuses?includeInactive=true').set('Cookie', adminA).expect(200));
    expect(statusesA.map((s) => s.id)).not.toContain(bIds.status);
    expect(statusesA).toHaveLength(4);
    const board = bodyOf<BoardBody>(await apiGet(t.server, '/tasks/board').set('Cookie', adminA).expect(200));
    expect(board.columns.map((column) => column.status.id)).not.toContain(bIds.status);
    expect((await listStatuses(t.server, adminB)).map((s) => s.name)).toContain('B lane');

    record('get', '/task-statuses');
    record('patch', '/task-statuses/:statusId');
    record('delete', '/task-statuses/:statusId');
    record('get', '/tasks/board');
    record('get', '/tasks/board/:statusId');
  });

  it("does not let tenant A use tenant B's statuses, people, or tasks in its own writes", async () => {
    const statusA = await statusIds(t.server, adminA);
    const post = (body: Record<string, unknown>) => apiPost(t.server, '/tasks').set('Cookie', adminA).send({ title: taskTitle(), ...body });
    expect(fieldsOf(await post({ statusId: bIds.status }).expect(400))).toEqual(['statusId']);
    expect(fieldsOf(await post({ parentId: bIds.task }).expect(400))).toEqual(['parentId']);

    const mine = await createTask(t.server, adminA);
    const own = `/tasks/${mine.id}`;
    expect(fieldsOf(await apiPatch(t.server, own).set('Cookie', adminA).send({ version: 1, statusId: bIds.status }).expect(400))).toEqual(['statusId']);
    expect(fieldsOf(await apiPost(t.server, `${own}/move`).set('Cookie', adminA).send({ version: 1, statusId: bIds.status }).expect(400))).toEqual(['statusId']);
    expect(fieldsOf(await apiPost(t.server, `${own}/move`).set('Cookie', adminA).send({ version: 1, statusId: statusA.TODO, afterTaskId: bIds.task }).expect(400))).toEqual(['afterTaskId']);

    // A person in tenant B gets the same answer as an id that exists nowhere.
    const nobody = '00000000-0000-4000-8000-000000000000';
    const answers = async (userId: string) => {
      const responses = [
        await post({ assigneeId: userId }),
        await apiPatch(t.server, own).set('Cookie', adminA).send({ version: 1, assigneeId: userId }),
        await apiPost(t.server, `${own}/watchers`).set('Cookie', adminA).send({ userId }),
        await apiDelete(t.server, `${own}/watchers/${userId}`).set('Cookie', adminA),
      ];
      return responses.map((response) => ({ status: response.status, type: problemOf(response).type, fields: fieldsOf(response) }));
    };
    const forB = await answers(bIds.user);
    expect(forB.every((answer) => answer.status >= 400 && answer.status < 500)).toBe(true);
    expect(forB).toEqual(await answers(nobody));
    await apiPost(t.server, '/task-statuses').set('Cookie', adminA).send({ name: 'B lane', category: 'IN_PROGRESS' }).expect(201);

    const unchanged = bodyOf<TaskBody>(await apiGet(t.server, own).set('Cookie', adminA).expect(200));
    expect(unchanged).toMatchObject({ version: 1, status: { id: statusA.TODO }, assigneeId: null });

    record('post', '/tasks');
    record('post', '/task-statuses');
  });

  it("leaves tenant B's tasks out of every list in tenant A", async () => {
    const own = await createTask(t.server, adminA);
    const ids = (tasks: { id: string }[]) => tasks.map((task) => task.id);
    const listed = ids(await allPages<TaskBody>(t.server, adminA, '/tasks?archived=include'));
    expect(listed).toContain(own.id);
    for (const id of Object.values(bIds)) {
      expect(listed).not.toContain(id);
    }
    expect(await allPages(t.server, adminA, `/tasks?assigneeId=${bIds.user}`)).toEqual([]);
    expect(await allPages(t.server, adminA, `/tasks?parentId=${bIds.task}`)).toEqual([]);
    expect(await allPages(t.server, adminA, `/tasks?q=${encodeURIComponent('B task')}`)).toEqual([]);
    expect(await allPages(t.server, adminA, '/tasks/mine')).toEqual([]);
    const board = bodyOf<BoardBody>(await apiGet(t.server, '/tasks/board').set('Cookie', adminA).expect(200));
    const onBoard = board.columns.flatMap((column) => ids(column.items));
    expect(onBoard).toContain(own.id);
    expect(onBoard.filter((id) => Object.values(bIds).includes(id))).toEqual([]);
    expect(ids(await allPages<TaskBody>(t.server, adminB, '/tasks')).sort()).toEqual([bIds.subtask, bIds.task].sort());

    record('get', '/tasks');
    record('get', '/tasks/mine');
  });

  it('covers every task route', () => {
    const taskRoutes = registeredRoutes(t.app)
      .filter((route) => /^\/(tasks|task-statuses)\b/.test(route.path))
      .map((route) => `${route.method} ${route.path}`)
      .sort();
    expect(taskRoutes).toHaveLength(25);
    expect([...tested].sort()).toEqual(taskRoutes);
  });

  it("keeps tenant B's rows invisible and unwritable from tenant A's context, and from no context", async () => {
    const [statusA] = (await listStatuses(t.server, adminA)).map((s) => s.id);
    const reads = await prisma.withTenant(a.id, async (tx) => [
      await tx.task.findMany({ where: { id: { in: [bIds.task, bIds.subtask, bIds.archived] } } }),
      await tx.taskStatus.findMany({ where: { id: bIds.status } }),
      await tx.taskWatcher.findMany({ where: { taskId: bIds.task } }),
      await tx.taskActivity.findMany({ where: { taskId: bIds.task } }),
    ]);
    expect(reads).toEqual([[], [], [], []]);

    const updates = await prisma.withTenant(a.id, async (tx) => [
      await tx.task.updateMany({ where: { id: bIds.task }, data: { title: 'Taken over', statusId: statusA } }),
      await tx.taskStatus.updateMany({ where: { id: bIds.status }, data: { name: 'Taken over' } }),
      await tx.taskWatcher.deleteMany({ where: { taskId: bIds.task } }),
    ]);
    expect(updates.map((u) => u.count)).toEqual([0, 0, 0]);

    await expect(
      prisma.withTenant(a.id, (tx) => tx.taskStatus.create({ data: { tenantId: b.id, name: 'Planted', category: 'TODO', sortOrder: 9 } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) =>
        tx.task.create({ data: { tenantId: b.id, title: 'Planted', statusId: bIds.status, priority: 'LOW', creatorId: bIds.user, sortOrder: 99_999 } }),
      ),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) => tx.taskWatcher.create({ data: { tenantId: b.id, taskId: bIds.archived, userId: bIds.user } })),
    ).rejects.toThrow(/row-level security policy/);
    await expect(
      prisma.withTenant(a.id, (tx) => tx.taskActivity.create({ data: { tenantId: b.id, taskId: bIds.task, type: 'UPDATED', data: {} } })),
    ).rejects.toThrow(/row-level security policy/);

    const app = appClient({ poolSize: 1 });
    try {
      await runInTenant(app, b.id, (tx) => tx.task.count());
      const noContext = [await app.task.count(), await app.taskStatus.count(), await app.taskWatcher.count(), await app.taskActivity.count()];
      expect(noContext).toEqual([0, 0, 0, 0]);
    } finally {
      await app.$disconnect();
    }

    const intact = await runInTenant(owner, b.id, async (tx) => [
      await tx.task.findUniqueOrThrow({ where: { id: bIds.task } }),
      await tx.taskStatus.findUniqueOrThrow({ where: { id: bIds.status } }),
      await tx.taskWatcher.count({ where: { taskId: bIds.task } }),
    ] as const);
    expect([intact[0].title, intact[0].statusId, intact[1].name, intact[2]]).toEqual(['B task', bIds.status, 'B lane', 2]);
  });
});
