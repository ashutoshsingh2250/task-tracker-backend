import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ATTENDANCE_RECOMPUTE_QUEUE, AttendanceDayService, type RecomputeJob } from '../../src/attendance/attendance-day.service.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { closedPort } from '../support/closed-port.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiPost, bodyOf, createTestApp, type TestApp, testSecrets } from '../support/test-app.js';

async function closeWithin(app: TestApp | undefined): Promise<void> {
  if (!app) return;
  await Promise.race([app.close(), new Promise<void>((resolve) => setTimeout(resolve, 1_000))]);
}
describe('Punch recompute queue', () => {
  // Same secrets in both apps, so a session created while Redis was up is valid in the outage app.
  const secrets = testSecrets();
  let healthy: TestApp;
  let outage: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;

  beforeAll(async () => {
    healthy = await createTestApp({ secrets, realRecompute: true });
    outage = await createTestApp({ secrets, realRecompute: true, env: { REDIS_URL: `redis://127.0.0.1:${await closedPort()}` } });
    owner = ownerClient();
    tenant = await seedTenant(owner);
  }, 30_000);

  afterAll(async () => {
    await Promise.all([closeWithin(healthy), closeWithin(outage), owner?.$disconnect()]);
  }, 30_000);

  async function employee() {
    const signedIn = await seedSignedInUser(owner, healthy.server, tenant, 'EMPLOYEE');
    await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: signedIn.user.id }, data: { consentAt: new Date() } }));
    return signedIn;
  }

  const punch = (t: TestApp, cookie: string) =>
    apiPost(t.server, '/attendance/punch')
      .set('Cookie', cookie)
      .set('Idempotency-Key', randomUUID())
      .send({ type: 'IN', lat: 18.5204, lng: 73.8567, accuracyM: 10, clientTime: new Date().toISOString() });

  it('queues one recompute job carrying ids and the date only', async () => {
    const { user, cookie } = await employee();
    const body = bodyOf<{ punch: { workDate: string } }>(await punch(healthy, cookie).expect(201));
    const queue = healthy.app.get<Queue<RecomputeJob>>(getQueueToken(ATTENDANCE_RECOMPUTE_QUEUE));
    let jobs: Awaited<ReturnType<typeof queue.getJobs>> = [];
    for (let attempt = 0; attempt < 20; attempt += 1) {
      jobs = (await queue.getJobs(['waiting', 'active', 'delayed', 'prioritized'])).filter((job) => job.data.userId === user.id);
      if (jobs.length > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    try {
      expect(jobs).toHaveLength(1);
      expect(jobs[0].name).toBe('recompute');
      expect(jobs[0].data).toEqual({ tenantId: tenant.id, userId: user.id, workDate: body.punch.workDate });
      expect(jobs[0].opts.attempts).toBe(5);
    } finally {
      await Promise.all(jobs.map(async (job) => {
        if ((await job.getState()) !== 'active') {
          await job.remove();
        }
      }));
    }
  });

  it('saves and answers while Redis is unreachable, logging that the recompute was not queued', async () => {
    const { user, cookie } = await employee();
    const warn = vi.spyOn(Logger.prototype, 'warn');
    try {
      const started = Date.now();
      const body = bodyOf<{ punch: { id: string; status: string } }>(await punch(outage, cookie).expect(201));
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(body.punch.status).toBe('FLAGGED');
      const rows = await runInTenant(owner, tenant.id, (tx) => tx.punch.findMany({ where: { userId: user.id } }));
      expect(rows.map((r) => r.id)).toEqual([body.punch.id]);
      const messages = warn.mock.calls.map(([message]) => String(message));
      expect(messages.some((m) => m.includes(`Could not queue the attendance recompute for punch ${body.punch.id}`))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('stores the missed day from database state while Redis is still down: the sweep reads punches, not the queue', async () => {
    const { user, cookie } = await employee();
    const body = bodyOf<{ punch: { id: string; workDate: string } }>(await punch(outage, cookie).expect(201));
    const stored = () =>
      runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findMany({ where: { userId: user.id }, select: { workDate: true, punchCount: true, status: true } }));
    expect(await stored()).toEqual([]);

    // No shift assignment, so no recompute request: only the stale-day query can find it.
    const report = await outage.app.get(AttendanceDayService).sweepTenant(tenant.id);
    expect(report.stale).toBeGreaterThanOrEqual(1);
    expect(await stored()).toEqual([{ workDate: new Date(`${body.punch.workDate}T00:00:00Z`), punchCount: 1, status: 'INCOMPLETE' }]);

    const again = await outage.app.get(AttendanceDayService).sweepTenant(tenant.id);
    expect(again.stale).toBe(0);
  });
});
