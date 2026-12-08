import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { createTask, statusIds } from '../support/task-fixtures.js';
import { apiPatch, apiPost, createTestApp, type TestApp } from '../support/test-app.js';

describe('Task notification event hooks', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;
  let watcher: Awaited<ReturnType<typeof seedSignedInUser>>;
  let doneStatusId: string;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    watcher = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    doneStatusId = (await statusIds(t.server, admin.cookie)).DONE;
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('persists watcher completion notifications for in-app and enabled email channels', async () => {
    const task = await createTask(t.server, admin.cookie, { title: 'Notify watchers', assigneeId: admin.user.id });
    await apiPost(t.server, `/tasks/${task.id}/watchers`).set('Cookie', admin.cookie).send({ userId: watcher.user.id }).expect(204);
    const result = await apiPatch(t.server, `/tasks/${task.id}`).set('Cookie', admin.cookie).send({ version: task.version, statusId: doneStatusId }).expect(200);
    const response = result.body as { version: number };
    const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { userId: watcher.user.id, type: 'task_completed' }, orderBy: { channel: 'asc' } }));
    expect(response.version).toBe(task.version + 1);
    expect(rows.map((row) => row.channel).sort()).toEqual(['EMAIL', 'IN_APP']);
  });
});
