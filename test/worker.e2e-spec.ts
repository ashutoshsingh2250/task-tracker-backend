import { Test, type TestingModule } from '@nestjs/testing';
import type { Job } from 'bullmq';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AttendanceDayService, type RecomputeJob } from '../src/attendance/attendance-day.service.js';
import { AttendanceRecomputeProcessor, RecomputeSweepScheduler } from '../src/attendance/attendance-recompute.processor.js';
import { runInTenant } from '../src/prisma/prisma.service.js';
import { SECURITY_NOTICE_SENDER, SecurityNoticeService } from '../src/auth/notice/security-notice.js';
import { OtpDeliveryService } from '../src/auth/otp/otp-delivery.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { WorkerModule } from '../src/worker.module.js';
import { ownerClient } from './database/helpers.js';
import { auditActions, seedTenant, seedUser } from './support/auth-fixtures.js';
import { InvitationInbox, NoticeInbox, TEST_ORIGIN, testEnv, testSecrets } from './support/test-app.js';
import {
  INVITATION_CONCURRENCY,
  INVITATION_RATE_MAX,
  INVITATION_RATE_WINDOW_MS,
  INVITATION_SENDER,
  InvitationService,
} from '../src/users/invitation/invitation.js';
import { InvitationProcessor } from '../src/users/invitation/invitation.processor.js';
import { EMAIL_NOTIFICATION_QUEUE, NOTIFICATION_RECOVERY_QUEUE, PUSH_NOTIFICATION_QUEUE } from '../src/notifications/notification-delivery.js';
import { TASK_REMINDER_QUEUE } from '../src/tasks/task-maintenance.service.js';
import { NotificationDeliveryProcessor, NotificationRecoveryProcessor, NotificationRecoveryScheduler, PushNotificationDeliveryProcessor } from '../src/notifications/notification-delivery.processor.js';
import { getQueueToken } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';

// Compiled but not initialized, so no BullMQ worker starts consuming from the shared local Redis.
describe('Worker module', () => {
  let moduleRef: TestingModule;
  let owner: PrismaClient;
  const inbox = new NoticeInbox();
  const invitations = new InvitationInbox();
  const emailQueue = { add: () => Promise.resolve(undefined), upsertJobScheduler: () => Promise.resolve(undefined) } as unknown as Queue;
  const pushQueue = { add: () => Promise.resolve(undefined), upsertJobScheduler: () => Promise.resolve(undefined) } as unknown as Queue;
  const recoveryQueue = { add: () => Promise.resolve(undefined), upsertJobScheduler: () => Promise.resolve(undefined) } as unknown as Queue;

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule.forRoot(testEnv(), testSecrets())] })
      .overrideProvider(SECURITY_NOTICE_SENDER)
      .useValue(inbox)
      .overrideProvider(INVITATION_SENDER)
      .useValue(invitations)
      .overrideProvider(getQueueToken(EMAIL_NOTIFICATION_QUEUE))
      .useValue(emailQueue)
      .overrideProvider(getQueueToken(PUSH_NOTIFICATION_QUEUE))
      .useValue(pushQueue)
      .overrideProvider(getQueueToken(NOTIFICATION_RECOVERY_QUEUE))
      .useValue(recoveryQueue)
      .overrideProvider(TASK_REMINDER_QUEUE)
      .useValue(emailQueue)
      .compile();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([moduleRef.close(), owner.$disconnect()]);
  });

  it('wires OTP delivery, security notices, and invitations', () => {
    expect(moduleRef.get(OtpDeliveryService)).toBeInstanceOf(OtpDeliveryService);
    expect(moduleRef.get(SecurityNoticeService)).toBeInstanceOf(SecurityNoticeService);
    expect(moduleRef.get(InvitationService)).toBeInstanceOf(InvitationService);
  });

  it('wires notification delivery queues and recovery sweep', () => {
    expect(moduleRef.get(NotificationDeliveryProcessor)).toBeInstanceOf(NotificationDeliveryProcessor);
    expect(moduleRef.get(PushNotificationDeliveryProcessor)).toBeInstanceOf(PushNotificationDeliveryProcessor);
    expect(moduleRef.get(NotificationRecoveryProcessor)).toBeInstanceOf(NotificationRecoveryProcessor);
    expect(moduleRef.get(NotificationRecoveryScheduler)).toBeInstanceOf(NotificationRecoveryScheduler);
    const options = Reflect.getMetadata('bullmq:worker_metadata', NotificationRecoveryProcessor) as { concurrency: number };
    expect(options).toEqual({ concurrency: 1 });
  });

  it('runs the recovery sweep and schedules notification retry scans', async () => {
    const processor = moduleRef.get(NotificationRecoveryProcessor);
    const job = { name: 'sweep' } as Job;
    await expect(processor.process(job)).resolves.toBeUndefined();
    const scheduler = moduleRef.get(NotificationRecoveryScheduler);
    await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();
  });

  it('sends an invitation with the tenant sign-in link, and skips users who are no longer invited', async () => {
    const tenant = await seedTenant(owner);
    const invited = await seedUser(owner, tenant.id, { password: null, status: 'INVITED' });
    const active = await seedUser(owner, tenant.id);
    const service = moduleRef.get(InvitationService);
    await service.deliver({ tenantId: tenant.id, userId: invited.id });
    await service.deliver({ tenantId: tenant.id, userId: active.id });
    expect(invitations.sent).toEqual([
      {
        recipient: invited.email,
        message: {
          locale: 'en',
          tenantName: tenant.name,
          email: invited.email,
          signInUrl: `${TEST_ORIGIN}/t/${tenant.slug}/login`,
          expiresAt: null,
        },
      },
    ]);
  });

  it('sends invitations with limited concurrency and a rate limit', () => {
    // @nestjs/bullmq's WORKER_METADATA key; it is not exported from the package root.
    const options = Reflect.getMetadata('bullmq:worker_metadata', InvitationProcessor) as { concurrency: number; limiter: object };
    expect(options).toEqual({
      concurrency: INVITATION_CONCURRENCY,
      limiter: { max: INVITATION_RATE_MAX, duration: INVITATION_RATE_WINDOW_MS },
    });
    expect(INVITATION_CONCURRENCY).toBeLessThanOrEqual(10);
  });

  it('recomputes an attendance day from its punches, storing it once and auditing it as the system', async () => {
    const tenant = await seedTenant(owner);
    const user = await seedUser(owner, tenant.id);
    const workDate = '2026-12-01';
    const at = (time: string) => new Date(`${workDate}T${time}+05:30`);
    await runInTenant(owner, tenant.id, (tx) =>
      tx.punch.createMany({
        data: (
          [
            ['IN', at('09:00:00')],
            ['OUT', at('17:30:00')],
          ] as const
        ).map(([type, serverTime]) => ({
          tenantId: tenant.id,
          userId: user.id,
          type,
          serverTime,
          lat: '18.520400',
          lng: '73.856700',
          withinGeofence: true,
          status: 'ACCEPTED' as const,
          source: 'WEB' as const,
          workDate: new Date(`${workDate}T00:00:00Z`),
        })),
      }),
    );
    const processor = moduleRef.get(AttendanceRecomputeProcessor);
    const job = { name: 'recompute', data: { tenantId: tenant.id, userId: user.id, workDate } } as Job<RecomputeJob>;
    await processor.process(job);
    await processor.process(job);

    const days = await runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findMany({ where: { userId: user.id } }));
    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({ status: 'PRESENT', workedMinutes: 510, punchCount: 2, shiftId: null, firstIn: at('09:00:00') });
    const audits = await auditActions(owner, tenant.id, days[0].id);
    expect(audits.map((a) => [a.action, a.actorType, a.actorId])).toEqual([['attendance_day.computed', 'SYSTEM', null]]);
  });

  it('runs the recompute sweep as a job, and schedules it', () => {
    expect(moduleRef.get(AttendanceDayService)).toBeInstanceOf(AttendanceDayService);
    expect(moduleRef.get(RecomputeSweepScheduler)).toBeInstanceOf(RecomputeSweepScheduler);
    const options = Reflect.getMetadata('bullmq:worker_metadata', AttendanceRecomputeProcessor) as { concurrency: number };
    expect(options).toEqual({ concurrency: 5 });
  });

  it('sends a security notice to the address and language stored for the user', async () => {
    const tenant = await seedTenant(owner);
    const user = await seedUser(owner, tenant.id);
    const occurredAt = new Date('2026-12-03T04:05:00Z');
    await moduleRef.get(SecurityNoticeService).deliver({
      tenantId: tenant.id,
      userId: user.id,
      kind: 'mfa_reset',
      occurredAt: occurredAt.toISOString(),
    });
    expect(inbox.sent).toEqual([{ recipient: user.email, message: { kind: 'mfa_reset', locale: 'en', occurredAt } }]);
  });
});
