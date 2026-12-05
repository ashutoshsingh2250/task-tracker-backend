import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { RateLimitUnavailableError, RedisThrottlerStorage } from '../../src/rate-limit/redis-throttler-storage.js';
import { MAX_TASKS_PER_DAY } from '../../src/tasks/task-rules.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { createTask, statusIds, type TaskBody, taskTitle } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

describe('Task limits', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  const post = (cookie: string, body: Record<string, unknown> = {}) => apiPost(t.server, '/tasks').set('Cookie', cookie).send({ title: taskTitle(), ...body });

  it(`allows ${MAX_TASKS_PER_DAY} creations per user per local day, counting concurrent ones and archived ones, then answers 429 until midnight`, async () => {
    const { cookie, user } = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const { cookie: other } = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF');
    const first = await createTask(t.server, cookie);
    await apiDelete(t.server, `/tasks/${first.id}?version=1`).set('Cookie', cookie).expect(200);
    for (let batch = 0; batch < 9; batch += 1) {
      const responses = await Promise.all(Array.from({ length: 10 }, () => post(cookie)));
      expect(responses.map((r) => r.status)).toEqual(responses.map(() => 201));
    }
    const racing = await Promise.all(Array.from({ length: 15 }, () => post(cookie)));
    expect(racing.filter((r) => r.status === 201)).toHaveLength(MAX_TASKS_PER_DAY - 91);
    const refused = racing.filter((r) => r.status === 429);
    expect(refused).toHaveLength(15 - (MAX_TASKS_PER_DAY - 91));
    expect(problemOf(refused[0])).toMatchObject({ type: 'urn:task-tracker:problem:task-daily-limit', status: 429, limit: MAX_TASKS_PER_DAY });
    const retryAfter = Number(refused[0].headers['retry-after']);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    expect(await runInTenant(owner, tenant.id, (tx) => tx.task.count({ where: { creatorId: user.id } }))).toBe(MAX_TASKS_PER_DAY);

    await post(other).expect(201);
    await post(cookie).expect(429);
    t.clock.advance((retryAfter - 2) * 1000);
    const later = await signIn(t.server, tenant.slug, user.email);
    await post(later).expect(429);
    t.clock.advance(2000);
    await post(later).expect(201);
  }, 120_000);

  it('creates, edits, moves, and lists tasks while Redis is down', async () => {
    const { cookie } = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    const status = await statusIds(t.server, cookie);
    const storage = vi.spyOn(RedisThrottlerStorage.prototype, 'increment').mockRejectedValue(new RateLimitUnavailableError());
    try {
      const task = bodyOf<TaskBody>(await post(cookie, { priority: 'HIGH' }).expect(201));
      const edited = bodyOf<TaskBody>(await apiPatch(t.server, `/tasks/${task.id}`).set('Cookie', cookie).send({ version: task.version, title: 'Edited offline' }).expect(200));
      const moved = bodyOf<TaskBody>(await apiPost(t.server, `/tasks/${task.id}/move`).set('Cookie', cookie).send({ version: edited.version, statusId: status.IN_PROGRESS }).expect(200));
      expect(moved.status.id).toBe(status.IN_PROGRESS);
      await apiGet(t.server, `/tasks/${task.id}`).set('Cookie', cookie).expect(200);
      await apiGet(t.server, '/tasks').set('Cookie', cookie).expect(200);
      await apiGet(t.server, '/tasks/board').set('Cookie', cookie).expect(200);
      await apiGet(t.server, `/tasks/${task.id}/activity`).set('Cookie', cookie).expect(200);
      await apiDelete(t.server, `/tasks/${task.id}?version=${moved.version}`).set('Cookie', cookie).expect(200);
      expect(storage).toHaveBeenCalled();
    } finally {
      storage.mockRestore();
    }
  });
});
