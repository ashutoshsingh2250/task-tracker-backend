import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';
import { placeUser, seedOrg, seedSignedInUser } from '../support/rbac-fixtures.js';
import { allPages, createTask, type Page, statusIds, type TaskBody, taskTitle, taskTrailText } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface Person {
  name: string;
  id: string;
  cookie: string;
}

describe('Tasks', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: Person;
  let manager: Person;
  let teamLead: Person;
  let emp1: Person;
  let emp2: Person;
  let emp3: Person;
  let hr: Person;
  let status: Awaited<ReturnType<typeof statusIds>>;

  async function person(role: Parameters<typeof seedSignedInUser>[3], scope: Parameters<typeof seedSignedInUser>[4], scopeId: string | null, teamId: string | null): Promise<Person> {
    const seeded = await seedSignedInUser(owner, t.server, tenant, role, scope, scopeId);
    if (teamId) {
      await placeUser(owner, tenant.id, seeded.user.id, { teamId });
    }
    return { name: seeded.user.name, id: seeded.user.id, cookie: seeded.cookie };
  }

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = await person('TENANT_ADMIN', 'TENANT', null, null);
    manager = await person('MANAGER', 'TEAM', org.teamA.id, org.teamA.id);
    teamLead = await person('MANAGER', 'TEAM', org.teamA.id, org.teamA.id);
    emp1 = await person('EMPLOYEE', 'SELF', null, org.teamA.id);
    emp2 = await person('EMPLOYEE', 'SELF', null, org.teamB.id);
    emp3 = await person('EMPLOYEE', 'SELF', null, org.teamA.id);
    hr = await person('HR_ADMIN', 'TENANT', null, null);
    status = await statusIds(t.server, admin.cookie);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  const get = (who: Person, id: string) => apiGet(t.server, `/tasks/${id}`).set('Cookie', who.cookie);
  const patch = (who: Person, id: string, body: Record<string, unknown>) => apiPatch(t.server, `/tasks/${id}`).set('Cookie', who.cookie).send(body);
  const move = (who: Person, id: string, body: Record<string, unknown>) => apiPost(t.server, `/tasks/${id}/move`).set('Cookie', who.cookie).send(body);
  const archive = (who: Person, id: string, version: number) => apiDelete(t.server, `/tasks/${id}?version=${version}`).set('Cookie', who.cookie);
  const restore = (who: Person, id: string, version: number) => apiPost(t.server, `/tasks/${id}/restore`).set('Cookie', who.cookie).send({ version });
  const fieldsOf = (response: Parameters<typeof problemOf>[0]) => problemOf(response).errors?.map((e) => e.field);
  const ids = (tasks: { id: string }[]) => tasks.map((task) => task.id);

  it('replays concurrent offline changes without another version increment', async () => {
    const task = await createTask(t.server, emp1.cookie, { title: 'Offline edit' });
    const key = crypto.randomUUID();
    const send = () => patch(emp1, task.id, { version: task.version, title: 'Updated offline' }).set('Idempotency-Key', key).expect(200);
    const results = await Promise.all([send(), send()]);
    for (const result of results) expect(bodyOf<TaskBody>(result).version).toBe(task.version + 1);
    await patch(emp1, task.id, { version: task.version, title: 'Another change' }).set('Idempotency-Key', key).expect(409);
  });

  describe('create', () => {
    it('creates a task in the first TODO status with the creator watching, and validates the fields', async () => {
      const task = await createTask(t.server, emp1.cookie, { title: '  Count the pallets  ', description: 'Line one\nLine two', priority: 'HIGH', dueAt: '2040-01-02T18:00:00+05:30' });
      expect(task).toMatchObject({
        title: 'Count the pallets',
        description: 'Line one\nLine two',
        status: { id: status.TODO, category: 'TODO' },
        priority: 'HIGH',
        assigneeId: null,
        creatorId: emp1.id,
        parentId: null,
        dueAt: '2040-01-02T12:30:00.000Z',
        completedAt: null,
        overdue: false,
        version: 1,
        archivedAt: null,
        subtaskCount: 0,
        watching: true,
        warnings: [],
      });
      expect((await createTask(t.server, emp1.cookie)).priority).toBe('MEDIUM');

      const post = (body: Record<string, unknown>) => apiPost(t.server, '/tasks').set('Cookie', emp1.cookie).send(body);
      expect(fieldsOf(await post({ title: '   ' }).expect(400))).toEqual(['title']);
      expect(fieldsOf(await post({ title: 'a'.repeat(201) }).expect(400))).toEqual(['title']);
      expect(fieldsOf(await post({ title: 'Two\nlines' }).expect(400))).toEqual(['title']);
      expect(fieldsOf(await post({ title: 'Long notes', description: 'a'.repeat(5001) }).expect(400))).toEqual(['description']);
      expect(fieldsOf(await post({ title: 'Backwards', startAt: '2040-01-02T00:00:00Z', dueAt: '2040-01-01T00:00:00Z' }).expect(400))).toEqual(['dueAt']);
      expect(fieldsOf(await post({ title: 'No offset', dueAt: '2040-01-02T00:00:00' }).expect(400))).toEqual(['dueAt']);
      expect(fieldsOf(await post({ title: 'Bad priority', priority: 'CRITICAL' }).expect(400))).toEqual(['priority']);
      expect(fieldsOf(await post({ title: 'Unknown status', statusId: '00000000-0000-4000-8000-000000000000' }).expect(400))).toEqual(['statusId']);
      await post({ title: 'Extra', tenantId: tenant.id }).expect(400);
      await post({ title: 'Same time', startAt: '2040-01-01T00:00:00Z', dueAt: '2040-01-01T00:00:00Z' }).expect(201);
    });

    it('lets anyone with tasks:write assign themselves, and needs tasks:assign covering anyone else, who must be active', async () => {
      expect((await createTask(t.server, emp1.cookie, { assigneeId: emp1.id })).assigneeId).toBe(emp1.id);
      expect(problemOf(await apiPost(t.server, '/tasks').set('Cookie', emp1.cookie).send({ title: 'Hand off', assigneeId: emp3.id }).expect(403)).type).toMatch(/permission-denied$/);

      const assigned = await createTask(t.server, manager.cookie, { assigneeId: emp1.id });
      expect(assigned).toMatchObject({ assigneeId: emp1.id, creatorId: manager.id, assigneeName: emp1.name, assignedByName: manager.name });
      const watchers = bodyOf<Page<{ userId: string }>>(await apiGet(t.server, `/tasks/${assigned.id}/watchers`).set('Cookie', manager.cookie).expect(200));
      expect(watchers.items.map((w) => w.userId).sort()).toEqual([emp1.id, manager.id].sort());

      expect(problemOf(await apiPost(t.server, '/tasks').set('Cookie', manager.cookie).send({ title: 'Out of team', assigneeId: emp2.id }).expect(403)).type).toMatch(/out-of-scope$/);
      for (const userStatus of ['DEACTIVATED', 'INVITED'] as const) {
        const inactive = await seedUser(owner, tenant.id, { status: userStatus });
        await placeUser(owner, tenant.id, inactive.id, { teamId: org.teamA.id });
        expect(fieldsOf(await apiPost(t.server, '/tasks').set('Cookie', manager.cookie).send({ title: 'Inactive', assigneeId: inactive.id }).expect(400))).toEqual(['assigneeId']);
      }
      expect(problemOf(await apiPost(t.server, '/tasks').set('Cookie', hr.cookie).send({ title: 'HR task' }).expect(403)).type).toMatch(/permission-denied$/);
    });
  });

  describe('visibility', () => {
    it("hides another employee's task, shows team tasks to the manager, and leaves hidden tasks out of lists", async () => {
      const own = await createTask(t.server, emp1.cookie);
      const other = await createTask(t.server, emp2.cookie);

      expect(problemOf(await get(emp2, own.id).expect(404)).type).toMatch(/not-found$/);
      await get(emp1, own.id).expect(200);
      await get(manager, own.id).expect(200);
      await get(manager, other.id).expect(404);
      await get(admin, other.id).expect(200);
      await get(hr, other.id).expect(200);

      expect(ids(await allPages<TaskBody>(t.server, emp2.cookie, '/tasks?limit=100'))).not.toContain(own.id);
      const managerList = ids(await allPages<TaskBody>(t.server, manager.cookie, '/tasks?limit=100'));
      expect(managerList).toContain(own.id);
      expect(managerList).not.toContain(other.id);

      // Hidden tasks cannot be changed, moved, archived, watched, or read through their activity either.
      await patch(emp2, own.id, { version: 1, priority: 'LOW' }).expect(404);
      await move(emp2, own.id, { version: 1, statusId: status.DONE }).expect(404);
      await archive(emp2, own.id, 1).expect(404);
      await apiPost(t.server, `/tasks/${own.id}/watchers`).set('Cookie', emp2.cookie).send({ userId: emp2.id }).expect(404);
      await apiGet(t.server, `/tasks/${own.id}/activity`).set('Cookie', emp2.cookie).expect(404);
      await apiGet(t.server, `/tasks/${own.id}/watchers`).set('Cookie', emp2.cookie).expect(404);
    });

    it('follows the assignee for scope: a team task assigned outside the team leaves the manager, and the creator keeps it', async () => {
      const task = await createTask(t.server, emp1.cookie);
      await get(manager, task.id).expect(200);
      const reassigned = bodyOf<TaskBody>(await patch(admin, task.id, { version: 1, assigneeId: emp2.id }).expect(200));
      expect(reassigned.assigneeId).toBe(emp2.id);
      const audit = await apiGet(t.server, '/audit-logs').set('Cookie', admin.cookie).query({ entityType: 'Task', entityId: task.id }).expect(200);
      expect(bodyOf<{ taskPeople: Record<string, string> }>(audit).taskPeople).toMatchObject({ [emp2.id]: emp2.name, [admin.id]: admin.name });
      const labels = { assigneeName: emp2.name, assignedByName: admin.name, automaticAssignment: false };
      expect(reassigned).toMatchObject(labels);
      const list = await apiGet(t.server, '/tasks').set('Cookie', emp2.cookie).query({ limit: 100 }).expect(200);
      expect(bodyOf<Page<TaskBody>>(list).items.find(row => row.id === task.id)).toMatchObject(labels);
      const history = await apiGet(t.server, '/tasks/' + task.id + '/activity').set('Cookie', emp2.cookie).expect(200);
      expect(bodyOf<Page<{ type: string }>>(history).items.find(item => item.type === 'ASSIGNED')).toMatchObject({ actorName: admin.name });
      await get(manager, task.id).expect(404);
      await get(emp1, task.id).expect(200);
      await get(emp2, task.id).expect(200);
    });

    it('shows a watched task to a watcher who has no other way to see it, until they unwatch', async () => {
      const task = await createTask(t.server, admin.cookie, { assigneeId: emp2.id });
      const moved = bodyOf<TaskBody>(await patch(admin, task.id, { version: task.version, assigneeId: emp1.id }).expect(200));
      expect(moved.assigneeId).toBe(emp1.id);
      const seen = bodyOf<TaskBody>(await get(emp2, task.id).expect(200));
      expect(seen.watching).toBe(true);
      expect(ids(await allPages<TaskBody>(t.server, emp2.cookie, '/tasks?watching=true'))).toContain(task.id);
      await apiDelete(t.server, `/tasks/${task.id}/watchers/${emp2.id}`).set('Cookie', emp2.cookie).expect(204);
      await get(emp2, task.id).expect(404);
    });
  });

  describe('edit and reassign', () => {
    it('lets the creator and the assignee edit; others with tasks:assign may only reassign within their scope', async () => {
      const task = await createTask(t.server, admin.cookie, { assigneeId: emp1.id });
      const edited = bodyOf<TaskBody>(await patch(emp1, task.id, { version: 1, title: 'Edited by assignee', priority: 'URGENT', startAt: '2040-01-01T09:00:00Z', dueAt: '2040-01-01T17:00:00Z' }).expect(200));
      expect(edited).toMatchObject({ title: 'Edited by assignee', priority: 'URGENT', version: 2, startAt: '2040-01-01T09:00:00.000Z' });
      expect(fieldsOf(await patch(emp1, task.id, { version: 2, startAt: '2040-01-02T09:00:00Z' }).expect(400))).toEqual(['startAt']);
      await patch(emp1, task.id, { version: 2 }).expect(400);

      expect(problemOf(await patch(manager, task.id, { version: 2, title: 'Manager edit' }).expect(403)).type).toMatch(/task-not-editable$/);
      expect(problemOf(await patch(emp1, task.id, { version: 2, assigneeId: null }).expect(403)).type).toMatch(/permission-denied$/);
      const handed = bodyOf<TaskBody>(await patch(manager, task.id, { version: 2, assigneeId: emp3.id }).expect(200));
      expect(handed).toMatchObject({ assigneeId: emp3.id, version: 3 });
      expect(problemOf(await patch(manager, task.id, { version: 3, assigneeId: emp2.id }).expect(403)).type).toMatch(/out-of-scope$/);
      const claimed = bodyOf<TaskBody>(await patch(manager, task.id, { version: 3, assigneeId: manager.id }).expect(200));
      expect(claimed.assigneeId).toBe(manager.id);
      const watchers = bodyOf<Page<{ userId: string }>>(await apiGet(t.server, `/tasks/${task.id}/watchers`).set('Cookie', admin.cookie).expect(200));
      expect(watchers.items.map((w) => w.userId).sort()).toEqual([admin.id, emp1.id, emp3.id, manager.id].sort());

      const inactive = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      expect(fieldsOf(await patch(admin, task.id, { version: 4, assigneeId: inactive.id }).expect(400))).toEqual(['assigneeId']);
      await patch(admin, task.id, { version: 4, assigneeId: null }).expect(200);
    });

    it('returns 409 with the current version for a stale version on every change', async () => {
      const task = await createTask(t.server, emp1.cookie);
      await patch(emp1, task.id, { version: 1, priority: 'LOW' }).expect(200);
      for (const response of [
        await patch(emp1, task.id, { version: 1, priority: 'HIGH' }),
        await move(emp1, task.id, { version: 1, statusId: status.DONE }),
        await archive(emp1, task.id, 1),
      ]) {
        expect(response.status).toBe(409);
        expect(problemOf(response)).toMatchObject({ currentVersion: 2 });
        expect(problemOf(response).type).toMatch(/task-version-conflict$/);
      }
      const archived = bodyOf<TaskBody>(await archive(emp1, task.id, 2).expect(200));
      expect(problemOf(await restore(emp1, task.id, 2).expect(409))).toMatchObject({ currentVersion: 3 });
      await restore(emp1, task.id, archived.version).expect(200);
      expect(bodyOf<TaskBody>(await get(emp1, task.id).expect(200)).version).toBe(4);
    });

    it('lets only one of two concurrent changes at the same version win', async () => {
      const task = await createTask(t.server, emp1.cookie);
      const results = await Promise.all([patch(emp1, task.id, { version: 1, priority: 'LOW' }), patch(emp1, task.id, { version: 1, priority: 'HIGH' })]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(bodyOf<TaskBody>(await get(emp1, task.id).expect(200)).version).toBe(2);
    });
  });

  describe('subtasks', () => {
    it('allows one level only, under a live parent the creator can see in the same tenant', async () => {
      const parent = await createTask(t.server, emp1.cookie);
      const child = await createTask(t.server, emp1.cookie, { parentId: parent.id });
      expect(child.parentId).toBe(parent.id);
      expect(bodyOf<TaskBody>(await get(emp1, parent.id).expect(200))).toMatchObject({ subtaskCount: 1, openSubtaskCount: 1 });

      const post = (who: Person, body: Record<string, unknown>) => apiPost(t.server, '/tasks').set('Cookie', who.cookie).send({ title: taskTitle('Sub'), ...body });
      expect(problemOf(await post(emp1, { parentId: child.id }).expect(400)).errors?.[0].messages[0]).toMatch(/subtask cannot have subtasks/);
      expect(fieldsOf(await post(emp2, { parentId: parent.id }).expect(400))).toEqual(['parentId']);
      expect(fieldsOf(await post(emp1, { parentId: '00000000-0000-4000-8000-000000000000' }).expect(400))).toEqual(['parentId']);
      const other = await seedTenant(owner);
      const outsider = await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN');
      expect(fieldsOf(await apiPost(t.server, '/tasks').set('Cookie', outsider.cookie).send({ title: 'Cross', parentId: parent.id }).expect(400))).toEqual(['parentId']);

      const archivedParent = await createTask(t.server, emp1.cookie);
      await archive(emp1, archivedParent.id, 1).expect(200);
      expect(fieldsOf(await post(emp1, { parentId: archivedParent.id }).expect(400))).toEqual(['parentId']);
      await apiPatch(t.server, `/tasks/${child.id}`).set('Cookie', emp1.cookie).send({ version: 1, parentId: archivedParent.id }).expect(400);
    });

    it('caps a parent at 50 live subtasks, counting concurrent creations one at a time', async () => {
      const creator = await person('TENANT_ADMIN', 'TENANT', null, null);
      const parent = await createTask(t.server, creator.cookie);
      for (let batch = 0; batch < 5; batch += 1) {
        await Promise.all(Array.from({ length: 10 }, () => createTask(t.server, creator.cookie, { parentId: parent.id })));
      }
      const extra = await Promise.all(Array.from({ length: 3 }, () => apiPost(t.server, '/tasks').set('Cookie', creator.cookie).send({ title: 'Over the cap', parentId: parent.id })));
      expect(extra.map((r) => r.status)).toEqual([409, 409, 409]);
      expect(problemOf(extra[0])).toMatchObject({ limit: 50 });
      expect(await runInTenant(owner, tenant.id, (tx) => tx.task.count({ where: { parentId: parent.id, deletedAt: null } }))).toBe(50);
    }, 60_000);

    it('completes a parent with open subtasks and warns, and sets and clears completion times', async () => {
      const parent = await createTask(t.server, emp1.cookie);
      const open = await createTask(t.server, emp1.cookie, { parentId: parent.id });
      const done = await createTask(t.server, emp1.cookie, { parentId: parent.id, statusId: status.DONE });
      expect(done.completedAt).toBe(t.clock.now().toISOString());
      expect(bodyOf<TaskBody>(await get(emp1, parent.id).expect(200))).toMatchObject({ subtaskCount: 2, openSubtaskCount: 1 });

      t.clock.advance(60_000);
      const completed = bodyOf<TaskBody>(await patch(emp1, parent.id, { version: 1, statusId: status.DONE }).expect(200));
      expect(completed).toMatchObject({ status: { category: 'DONE' }, completedAt: t.clock.now().toISOString(), warnings: [{ code: 'open-subtasks', openSubtaskCount: 1 }] });
      const reopened = bodyOf<TaskBody>(await patch(emp1, parent.id, { version: 2, statusId: status.IN_PROGRESS }).expect(200));
      expect(reopened).toMatchObject({ completedAt: null, warnings: [] });
      const viaMove = bodyOf<TaskBody>(await move(emp1, parent.id, { version: 3, statusId: status.DONE }).expect(200));
      expect(viaMove.warnings).toEqual([{ code: 'open-subtasks', openSubtaskCount: 1 }]);

      const closed = await apiPost(t.server, '/task-statuses').set('Cookie', admin.cookie).send({ name: taskTitle('Closed'), category: 'DONE' }).expect(201);
      t.clock.advance(60_000);
      const stillDone = bodyOf<TaskBody>(await move(emp1, parent.id, { version: 4, statusId: bodyOf<{ id: string }>(closed).id }).expect(200));
      expect(stillDone).toMatchObject({ completedAt: viaMove.completedAt, warnings: [] });

      const subtaskDone = bodyOf<TaskBody>(await move(emp1, open.id, { version: 1, statusId: status.DONE }).expect(200));
      expect(subtaskDone.warnings).toEqual([]);
      await move(emp1, parent.id, { version: 5, statusId: status.TODO }).expect(200);
      expect(bodyOf<TaskBody>(await move(emp1, parent.id, { version: 6, statusId: status.DONE }).expect(200)).warnings).toEqual([]);
    });
  });

  describe('archive and restore', () => {
    it('archives a parent with its live subtasks in one change, hides them from lists, and restores them together', async () => {
      const parent = await createTask(t.server, emp1.cookie);
      const first = await createTask(t.server, emp1.cookie, { parentId: parent.id });
      const second = await createTask(t.server, emp1.cookie, { parentId: parent.id });
      const earlier = bodyOf<TaskBody>(await archive(emp1, second.id, 1).expect(200));
      t.clock.advance(1000);

      const archived = bodyOf<TaskBody>(await archive(emp1, parent.id, 1).expect(200));
      expect(archived.archivedAt).toBe(t.clock.now().toISOString());
      expect(bodyOf<TaskBody>(await get(emp1, first.id).expect(200))).toMatchObject({ archivedAt: archived.archivedAt, version: 2 });

      const live = ids(await allPages<TaskBody>(t.server, emp1.cookie, '/tasks?limit=100'));
      expect(live).not.toContain(parent.id);
      expect(live).not.toContain(first.id);
      const only = ids(await allPages<TaskBody>(t.server, emp1.cookie, '/tasks?archived=only&limit=100'));
      expect(only).toEqual(expect.arrayContaining([parent.id, first.id, second.id]));
      expect(ids(await allPages<TaskBody>(t.server, emp1.cookie, '/tasks?archived=include&limit=100'))).toEqual(expect.arrayContaining([parent.id, first.id]));

      expect(problemOf(await patch(emp1, parent.id, { version: 2, priority: 'LOW' }).expect(409)).type).toMatch(/task-archived$/);
      expect(problemOf(await archive(emp1, parent.id, 2).expect(409)).type).toMatch(/task-archived$/);
      expect(problemOf(await restore(emp1, first.id, 2).expect(409)).type).toMatch(/parent-task-archived$/);
      expect(problemOf(await apiPost(t.server, `/tasks/${parent.id}/watchers`).set('Cookie', emp1.cookie).send({ userId: emp1.id }).expect(409)).type).toMatch(/task-archived$/);

      const restored = bodyOf<TaskBody>(await restore(emp1, parent.id, 2).expect(200));
      expect(restored).toMatchObject({ archivedAt: null, version: 3 });
      expect(bodyOf<TaskBody>(await get(emp1, first.id).expect(200))).toMatchObject({ archivedAt: null, version: 3 });
      expect(bodyOf<TaskBody>(await get(emp1, second.id).expect(200)).archivedAt).toBe(earlier.archivedAt);
      expect(problemOf(await restore(emp1, parent.id, 3).expect(409)).type).toMatch(/task-not-archived$/);
      await restore(emp1, second.id, earlier.version).expect(200);

      const audit = await runInTenant(owner, tenant.id, (tx) =>
        tx.auditLog.findMany({ where: { entityId: { in: [parent.id, first.id] }, action: { in: ['task.archived', 'task.restored'] } }, orderBy: { id: 'asc' } }),
      );
      expect(audit.map((row) => [row.entityId, row.action])).toEqual([
        [parent.id, 'task.archived'],
        [first.id, 'task.archived'],
        [parent.id, 'task.restored'],
        [first.id, 'task.restored'],
      ]);
      expect(audit[1].after).toMatchObject({ archivedWithTaskId: parent.id });
    });

    it('lets only editors archive and restore', async () => {
      const task = await createTask(t.server, emp1.cookie);
      expect(problemOf(await archive(manager, task.id, 1).expect(403)).type).toMatch(/task-not-editable$/);
      await archive(emp1, task.id, 1).expect(200);
      expect(problemOf(await restore(manager, task.id, 2).expect(403)).type).toMatch(/task-not-editable$/);
      await apiDelete(t.server, `/tasks/${task.id}`).set('Cookie', emp1.cookie).expect(400);
    });
  });

  describe('watchers', () => {
    it('lets people watch and unwatch themselves, and needs tasks:assign covering anyone else, who must see the task', async () => {
      const task = await createTask(t.server, emp1.cookie);
      const watchers = async () => bodyOf<Page<{ userId: string }>>(await apiGet(t.server, `/tasks/${task.id}/watchers`).set('Cookie', emp1.cookie).expect(200)).items.map((w) => w.userId);
      // Activity is ordered by time, and the test clock only moves when told.
      const add = (who: Person, userId: string) => {
        t.clock.advance(1);
        return apiPost(t.server, `/tasks/${task.id}/watchers`).set('Cookie', who.cookie).send({ userId });
      };
      const remove = (who: Person, userId: string) => {
        t.clock.advance(1);
        return apiDelete(t.server, `/tasks/${task.id}/watchers/${userId}`).set('Cookie', who.cookie);
      };

      expect(await watchers()).toEqual([emp1.id]);
      await remove(emp1, emp1.id).expect(204);
      await remove(emp1, emp1.id).expect(204);
      expect(await watchers()).toEqual([]);
      await add(emp1, emp1.id).expect(204);
      await add(emp1, emp1.id).expect(204);
      expect(await watchers()).toEqual([emp1.id]);

      expect(problemOf(await add(emp1, emp3.id).expect(403)).type).toMatch(/permission-denied$/);
      expect(problemOf(await add(manager, emp3.id).expect(409)).type).toMatch(/watcher-cannot-see-task$/);
      expect(problemOf(await add(manager, emp2.id).expect(403)).type).toMatch(/out-of-scope$/);
      const inactive = await seedUser(owner, tenant.id, { status: 'DEACTIVATED' });
      await placeUser(owner, tenant.id, inactive.id, { teamId: org.teamA.id });
      expect(fieldsOf(await add(manager, inactive.id).expect(400))).toEqual(['userId']);
      await add(manager, teamLead.id).expect(204);
      await add(manager, manager.id).expect(204);
      expect((await watchers()).sort()).toEqual([emp1.id, teamLead.id, manager.id].sort());

      expect(problemOf(await remove(emp1, teamLead.id).expect(403)).type).toMatch(/permission-denied$/);
      await remove(manager, teamLead.id).expect(204);
      await remove(hr, hr.id).expect(204);
      await add(hr, hr.id).expect(204);

      const activity = bodyOf<Page<{ type: string; userId?: string; watcher?: string; actorId: string }>>(
        await apiGet(t.server, `/tasks/${task.id}/activity?limit=100`).set('Cookie', emp1.cookie).expect(200),
      );
      expect(activity.items.filter((a) => a.type === 'WATCHER_CHANGED').map((a) => [a.actorId, a.userId, a.watcher])).toEqual([
        [hr.id, hr.id, 'added'],
        [manager.id, teamLead.id, 'removed'],
        [manager.id, manager.id, 'added'],
        [manager.id, teamLead.id, 'added'],
        [emp1.id, emp1.id, 'added'],
        [emp1.id, emp1.id, 'removed'],
      ]);
      const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { entityId: task.id, action: { in: ['task.watcher_added', 'task.watcher_removed'] } } }));
      expect(audit).toBe(6);
    });
  });

  describe('activity and audit', () => {
    it('records every change with field names and id, enum, and date values only, never the title or description text', async () => {
      const task = await createTask(t.server, admin.cookie, { title: 'Zebra stripes inventory', description: 'Quokka private notes', assigneeId: emp1.id, dueAt: '2040-03-01T10:00:00Z' });
      const steps = [
        () => patch(admin, task.id, { version: 1, title: 'Zebra renamed heading', description: 'Quokka second draft', priority: 'LOW' }),
        () => patch(admin, task.id, { version: 2, assigneeId: emp3.id, statusId: status.IN_PROGRESS }),
        () => move(admin, task.id, { version: 3, statusId: status.DONE }),
        () => archive(admin, task.id, 4),
        () => restore(admin, task.id, 5),
      ];
      for (const step of steps) {
        t.clock.advance(1);
        await step().expect(200);
      }

      const activity = bodyOf<Page<{ type: string; actorId: string; changes: { field: string; from?: string | null; to?: string | null }[] }>>(
        await apiGet(t.server, `/tasks/${task.id}/activity`).set('Cookie', admin.cookie).expect(200),
      );
      const types = activity.items.map((a) => a.type);
      expect(types.slice(0, 3)).toEqual(['RESTORED', 'ARCHIVED', 'MOVED']);
      // One change, so one time: the two rows of the reassignment and status change come in either order.
      expect(types.slice(3, 5).sort()).toEqual(['ASSIGNED', 'STATUS_CHANGED']);
      expect(types.slice(5)).toEqual(['UPDATED', 'CREATED']);
      expect(activity.items.every((a) => a.actorId === admin.id)).toBe(true);
      const byType = Object.fromEntries(activity.items.map((a) => [a.type, a.changes]));
      expect(byType.UPDATED).toEqual([{ field: 'priority', from: 'MEDIUM', to: 'LOW' }, { field: 'title' }, { field: 'description' }]);
      expect(byType.ASSIGNED).toEqual([{ field: 'assigneeId', from: emp1.id, to: emp3.id }]);
      expect(byType.STATUS_CHANGED[0]).toEqual({ field: 'statusId', from: status.TODO, to: status.IN_PROGRESS });
      expect(byType.MOVED.slice(0, 2).map((c) => c.field)).toEqual(['statusId', 'completedAt']);
      expect(byType.CREATED).toEqual(
        expect.arrayContaining([{ field: 'assigneeId', from: null, to: emp1.id }, { field: 'dueAt', from: null, to: '2040-03-01T10:00:00.000Z' }, { field: 'title' }, { field: 'description' }]),
      );

      const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ where: { entityId: task.id }, orderBy: { id: 'asc' } }));
      expect(audit.map((row) => row.action)).toEqual(['task.created', 'task.updated', 'task.updated', 'task.moved', 'task.archived', 'task.restored']);
      expect(audit[1].after).toMatchObject({ priority: 'LOW', changedFields: ['priority', 'title', 'description'] });

      const trail = await taskTrailText(owner, tenant.id);
      for (const word of ['Zebra', 'Quokka', 'stripes', 'private notes', 'second draft']) {
        expect(trail).not.toContain(word);
      }
    });
  });
});
