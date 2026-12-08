import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiRequest, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

interface NotificationPage {
  items: { id: string; type: string; payload: unknown; readAt: string | null; createdAt: string }[];
  nextCursor: string | null;
}

describe('Notifications API', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;
  let employee: Awaited<ReturnType<typeof seedSignedInUser>>;
  let otherTenant: Awaited<ReturnType<typeof seedTenant>>;
  let foreign: Awaited<ReturnType<typeof seedSignedInUser>>;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    employee = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    otherTenant = await seedTenant(owner);
    foreign = await seedSignedInUser(owner, t.server, otherTenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('requires authentication and returns only the caller in-app inbox', async () => {
    await apiGet(t.server, '/notifications').expect(401);
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.notification.create({ data: { tenantId: tenant.id, userId: admin.user.id, type: 'task_assigned', channel: 'IN_APP', payload: { taskId: 'one' }, dedupeKey: `e2e:${admin.user.id}:one` } });
      await tx.notification.create({ data: { tenantId: tenant.id, userId: employee.user.id, type: 'task_assigned', channel: 'IN_APP', payload: { taskId: 'two' }, dedupeKey: `e2e:${employee.user.id}:two` } });
    });
    const page = bodyOf<NotificationPage>(await apiGet(t.server, '/notifications').set('Cookie', admin.cookie).expect(200));
    expect(page.items.some((item) => (item.payload as { taskId?: string }).taskId === 'one')).toBe(true);
    expect(page.items.some((item) => (item.payload as { taskId?: string }).taskId === 'two')).toBe(false);
    expect(page.nextCursor).toBeNull();
  });

  it('updates and merges preferences only for the signed-in user', async () => {
    const response = await apiPatch(t.server, '/notifications/preferences').set('Cookie', employee.cookie).send({ email: false }).expect(200);
    expect(response.body).toEqual({ email: false });
    expect((await apiGet(t.server, '/notifications/preferences').set('Cookie', employee.cookie).expect(200)).body).toEqual({ email: false });
    await apiPatch(t.server, '/notifications/preferences').set('Cookie', employee.cookie).send({ push: 'no' }).expect(400);
    await apiPatch(t.server, '/notifications/preferences').set('Cookie', employee.cookie).send({ email: false, unknown: true }).expect(400);
    await apiPatch(t.server, '/notifications/preferences').set('Cookie', employee.cookie).send({}).expect(400);
    expect((await apiGet(t.server, '/notifications/preferences').set('Cookie', admin.cookie).expect(200)).body).toEqual({});
  });

  it('marks only the owner notification read and returns 404 for another user or tenant', async () => {
    const id = (await runInTenant(owner, tenant.id, (tx) => tx.notification.findFirstOrThrow({ where: { userId: admin.user.id, channel: 'IN_APP' }, select: { id: true } }))).id;
    await apiPatch(t.server, `/notifications/${id}/read`).set('Cookie', employee.cookie).expect(404);
    await apiPatch(t.server, `/notifications/${id}/read`).set('Cookie', foreign.cookie).expect(404);
    await apiPatch(t.server, `/notifications/${id}/read`).set('Cookie', admin.cookie).expect(204);
    const row = await runInTenant(owner, tenant.id, (tx) => tx.notification.findUniqueOrThrow({ where: { id }, select: { readAt: true } }));
    expect(row.readAt).toBeInstanceOf(Date);
  });

  it('returns disabled Web Push configuration when VAPID is absent', async () => {
    const result = await apiGet(t.server, '/notifications/push/config').set('Cookie', employee.cookie).expect(200);
    expect(result.body).toEqual({ enabled: false, publicKey: null });
    await apiRequest(t.server, 'put', '/notifications/push-subscriptions').set('Cookie', employee.cookie).send({ endpoint: 'https://push.example.test/e2e', keys: { p256dh: 'p'.repeat(32), auth: 'a'.repeat(16) } }).expect(400);
  });

  it('restricts delivery failures to settings:write and does not leak across tenants', async () => {
    await runInTenant(owner, tenant.id, (tx) => tx.notification.create({ data: { tenantId: tenant.id, userId: employee.user.id, type: 'task_assigned', channel: 'EMAIL', payload: {}, dedupeKey: `failure:${employee.user.id}`, status: 'FAILED', attempts: 4, lastError: 'DeliveryError' } }));
    const report = bodyOf<{ items: { userId: string; attempts: number }[] }>(await apiGet(t.server, '/notifications/admin/failures').set('Cookie', admin.cookie).expect(200));
    expect(report.items).toContainEqual(expect.objectContaining({ userId: employee.user.id, attempts: 4 }));
    await apiGet(t.server, '/notifications/admin/failures').set('Cookie', employee.cookie).expect(403);
    expect(bodyOf<{ items: unknown[] }>(await apiGet(t.server, '/notifications/admin/failures').set('Cookie', foreign.cookie).expect(200)).items).toHaveLength(0);
  });

  it('supports stable cursor pagination and rejects malformed cursors', async () => {
    const rows = await runInTenant(owner, tenant.id, async (tx) => {
      const created: { id: string }[] = [];
      for (let index = 0; index < 55; index += 1) {
        created.push(await tx.notification.create({ data: { tenantId: tenant.id, userId: admin.user.id, type: 'task_assigned', channel: 'IN_APP', payload: { index }, dedupeKey: `page:${admin.user.id}:${index}` }, select: { id: true } }));
      }
      return created;
    });
    const first = bodyOf<NotificationPage>(await apiGet(t.server, '/notifications').set('Cookie', admin.cookie).expect(200));
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const second = bodyOf<NotificationPage>(await apiGet(t.server, `/notifications?cursor=${encodeURIComponent(first.nextCursor!)}`).set('Cookie', admin.cookie).expect(200));
    expect(second.items.length).toBeGreaterThan(0);
    expect(new Set([...first.items, ...second.items].map((item) => item.id)).size).toBe(first.items.length + second.items.length);
    await apiGet(t.server, '/notifications?cursor=bad').set('Cookie', admin.cookie).expect(400);
    expect(rows).toHaveLength(55);
  });
});
