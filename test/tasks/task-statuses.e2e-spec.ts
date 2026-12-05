import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { createTask, listStatuses, type StatusBody, statusIds } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

describe('Task statuses', () => {
  let t: TestApp;
  let owner: PrismaClient;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  async function freshTenant() {
    const tenant = await seedTenant(owner);
    const admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    return { tenant, admin: admin.cookie, adminId: admin.user.id };
  }

  const create = (cookie: string, body: Record<string, unknown>) => apiPost(t.server, '/task-statuses').set('Cookie', cookie).send(body);
  const update = (cookie: string, id: string, body: Record<string, unknown>) => apiPatch(t.server, `/task-statuses/${id}`).set('Cookie', cookie).send(body);
  const deactivate = (cookie: string, id: string) => apiDelete(t.server, `/task-statuses/${id}`).set('Cookie', cookie);

  it('lists the seeded defaults to any task reader, in position order', async () => {
    const { tenant, admin } = await freshTenant();
    const statuses = await listStatuses(t.server, admin);
    expect(statuses.map((s) => [s.name, s.category, s.position, s.active])).toEqual([
      ['To do', 'TODO', 0, true],
      ['In progress', 'IN_PROGRESS', 1, true],
      ['In review', 'REVIEW', 2, true],
      ['Done', 'DONE', 3, true],
    ]);
    for (const role of ['EMPLOYEE', 'HR_ADMIN', 'MANAGER'] as const) {
      const { cookie } = await seedSignedInUser(owner, t.server, tenant, role, role === 'EMPLOYEE' ? 'SELF' : 'TENANT');
      expect((await listStatuses(t.server, cookie)).map((s) => s.id)).toEqual(statuses.map((s) => s.id));
    }
    const { cookie: none } = await seedSignedInUser(owner, t.server, tenant);
    expect(problemOf(await apiGet(t.server, '/task-statuses').set('Cookie', none).expect(403)).type).toMatch(/permission-denied$/);
  });

  it('creates a status at a position, moving later ones along, with an audit entry', async () => {
    const { tenant, admin, adminId } = await freshTenant();
    const created = bodyOf<StatusBody>(await create(admin, { name: ' Blocked ', category: 'IN_PROGRESS', position: 1 }).expect(201));
    expect(created).toMatchObject({ name: 'Blocked', category: 'IN_PROGRESS', position: 1, active: true });
    expect((await listStatuses(t.server, admin)).map((s) => [s.name, s.position])).toEqual([
      ['To do', 0],
      ['Blocked', 1],
      ['In progress', 2],
      ['In review', 3],
      ['Done', 4],
    ]);
    const atEnd = bodyOf<StatusBody>(await create(admin, { name: 'Shipped', category: 'DONE', position: 19 }).expect(201));
    expect(atEnd.position).toBe(5);

    const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ where: { entityId: created.id } }));
    expect(audit).toMatchObject([{ action: 'task_status.created', actorType: 'USER', actorId: adminId, entityType: 'TaskStatus' }]);
  });

  it('refuses a duplicate live name (ignoring case), a blank or long name, and more than 20 live statuses', async () => {
    const { admin } = await freshTenant();
    expect(problemOf(await create(admin, { name: 'to DO', category: 'TODO' }).expect(409)).type).toMatch(/task-status-name-taken$/);
    expect(problemOf(await create(admin, { name: '   ', category: 'TODO' }).expect(400)).errors?.map((e) => e.field)).toEqual(['name']);
    expect(problemOf(await create(admin, { name: 'a'.repeat(51), category: 'TODO' }).expect(400)).errors?.map((e) => e.field)).toEqual(['name']);
    await create(admin, { name: 'Nope', category: 'BACKLOG' }).expect(400);
    for (let index = 0; index < 16; index += 1) {
      await create(admin, { name: `Extra ${index}`, category: 'REVIEW' }).expect(201);
    }
    expect(problemOf(await create(admin, { name: 'One too many', category: 'REVIEW' }).expect(409)).type).toMatch(/task-status-limit-reached$/);
  });

  it('renames and repositions a status; a category change is refused while any task, archived ones included, uses it', async () => {
    const { tenant, admin } = await freshTenant();
    const ids = await statusIds(t.server, admin);
    const renamed = bodyOf<StatusBody>(await update(admin, ids.REVIEW, { name: 'QA', position: 0 }).expect(200));
    expect(renamed).toMatchObject({ name: 'QA', category: 'REVIEW', position: 0 });
    expect((await listStatuses(t.server, admin)).map((s) => s.name)).toEqual(['QA', 'To do', 'In progress', 'Done']);
    expect(problemOf(await update(admin, ids.REVIEW, { name: 'done' }).expect(409)).type).toMatch(/task-status-name-taken$/);
    await update(admin, ids.REVIEW, {}).expect(400);

    await update(admin, ids.REVIEW, { category: 'IN_PROGRESS' }).expect(200);
    const task = await createTask(t.server, admin, { statusId: ids.REVIEW });
    await apiDelete(t.server, `/tasks/${task.id}?version=${task.version}`).set('Cookie', admin).expect(200);
    const refused = problemOf(await update(admin, ids.REVIEW, { category: 'TODO' }).expect(409));
    expect(refused.type).toMatch(/task-status-in-use$/);
    expect(refused).toMatchObject({ taskCount: 0, archivedTaskCount: 1 });

    const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany({ where: { entityId: ids.REVIEW, action: 'task_status.updated' }, orderBy: { id: 'asc' } }));
    expect(audit[0]).toMatchObject({ before: { name: 'In review', position: 2 }, after: { name: 'QA', position: 0 } });
  });

  it('keeps one live TODO and one DONE status', async () => {
    const { admin } = await freshTenant();
    const ids = await statusIds(t.server, admin);
    expect(problemOf(await update(admin, ids.TODO, { category: 'IN_PROGRESS' }).expect(409))).toMatchObject({ category: 'TODO' });
    expect(problemOf(await deactivate(admin, ids.DONE).expect(409)).type).toMatch(/task-status-category-required$/);
    const second = bodyOf<StatusBody>(await create(admin, { name: 'Closed', category: 'DONE' }).expect(201));
    await deactivate(admin, ids.DONE).expect(200);
    expect(problemOf(await deactivate(admin, second.id).expect(409))).toMatchObject({ category: 'DONE' });
  });

  it('deactivates an unused status only, renumbers the rest, and lists it when asked', async () => {
    const { tenant, admin } = await freshTenant();
    const ids = await statusIds(t.server, admin);
    const task = await createTask(t.server, admin, { statusId: ids.IN_PROGRESS });
    const inUse = problemOf(await deactivate(admin, ids.IN_PROGRESS).expect(409));
    expect(inUse).toMatchObject({ taskCount: 1, archivedTaskCount: 0 });
    expect(inUse.detail).toContain('1 task uses it');

    await apiPost(t.server, `/tasks/${task.id}/move`).set('Cookie', admin).send({ statusId: ids.TODO, version: task.version }).expect(200);
    const gone = bodyOf<StatusBody>(await deactivate(admin, ids.IN_PROGRESS).expect(200));
    expect(gone).toMatchObject({ active: false });
    expect((await listStatuses(t.server, admin)).map((s) => [s.name, s.position])).toEqual([
      ['To do', 0],
      ['In review', 1],
      ['Done', 2],
    ]);
    const all = bodyOf<StatusBody[]>(await apiGet(t.server, '/task-statuses?includeInactive=true').set('Cookie', admin).expect(200));
    expect(all.map((s) => [s.name, s.active])).toEqual([
      ['To do', true],
      ['In review', true],
      ['Done', true],
      ['In progress', false],
    ]);
    expect(problemOf(await deactivate(admin, ids.IN_PROGRESS).expect(409)).type).toMatch(/task-status-inactive$/);
    expect(problemOf(await update(admin, ids.IN_PROGRESS, { name: 'Back' }).expect(409)).type).toMatch(/task-status-inactive$/);
    // A deactivated name can be reused, and tasks cannot be put in a deactivated status.
    await create(admin, { name: 'In progress', category: 'IN_PROGRESS' }).expect(201);
    expect(problemOf(await apiPost(t.server, '/tasks').set('Cookie', admin).send({ title: 'Late', statusId: ids.IN_PROGRESS }).expect(400)).errors?.map((e) => e.field)).toEqual(['statusId']);

    const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findFirstOrThrow({ where: { entityId: ids.IN_PROGRESS, action: 'task_status.deactivated' } }));
    expect(audit.after).toMatchObject({ name: 'In progress' });
  });

  it('needs settings:write at tenant scope to change statuses', async () => {
    const { tenant, admin } = await freshTenant();
    const ids = await statusIds(t.server, admin);
    for (const role of ['SITE_ADMIN', 'MANAGER', 'EMPLOYEE', 'HR_ADMIN'] as const) {
      const { cookie } = await seedSignedInUser(owner, t.server, tenant, role, role === 'EMPLOYEE' ? 'SELF' : 'TENANT');
      expect(problemOf(await create(cookie, { name: 'Mine', category: 'TODO' }).expect(403)).type).toMatch(/permission-denied$/);
      await update(cookie, ids.TODO, { name: 'Mine' }).expect(403);
      await deactivate(cookie, ids.REVIEW).expect(403);
    }
    const site = await runInTenant(owner, tenant.id, (tx) => tx.site.create({ data: { tenantId: tenant.id, name: 'Status site', timezone: 'UTC' } }));
    const { cookie: siteAdmin } = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN', 'SITE', site.id);
    expect(problemOf(await create(siteAdmin, { name: 'Mine', category: 'TODO' }).expect(403)).type).toMatch(/out-of-scope$/);
    await apiPatch(t.server, `/task-statuses/${ids.TODO}`).set('Cookie', admin).send({ name: 'Backlog' }).expect(200);
    await update(admin, '00000000-0000-4000-8000-000000000000', { name: 'Nobody' }).expect(404);
  });
});
