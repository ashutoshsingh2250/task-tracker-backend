import { describe, expect, it, vi } from 'vitest';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { NotificationDispatchService, NotificationEventService, channelEnabled, validatePushEndpoint } from './notification-delivery.js';
import type { DeliveryJob } from './notification-delivery.js';

const TENANT_ID = '6f1c2b0e-4d3a-4c1e-9b7a-2f8e5d6c4b3a';
const USER_ID = '8b6fbc4a-16ec-4a1e-9a35-c68c82e88c33';

function txMock() {
  const notificationUpsert = vi.fn().mockImplementation((input: { create: { channel: string } }) => Promise.resolve({ id: `notification-${input.create.channel}`, status: 'PENDING' }));
  const pushCount = vi.fn().mockResolvedValue(1);
  return {
    tx: { notification: { upsert: notificationUpsert }, pushSubscription: { count: pushCount } } as unknown as TenantTransaction,
    notificationUpsert,
    pushCount,
  };
}

describe('notification-delivery', () => {
  it('defaults enabled channels on and honors explicit channel opt-outs', () => {
    expect(channelEnabled(null, 'EMAIL')).toBe(true);
    expect(channelEnabled({ email: false }, 'EMAIL')).toBe(false);
    expect(channelEnabled({ push: false }, 'EMAIL')).toBe(true);
    expect(channelEnabled([], 'PUSH')).toBe(true);
  });

  it('accepts only safe HTTPS push endpoints', () => {
    expect(validatePushEndpoint('https://push.example.test/send/1')).toBe('https://push.example.test/send/1');
    for (const endpoint of ['http://push.example.test/x', 'https://user:pass@push.example.test/x', 'https://push.example.test/x#fragment', 'not a URL']) {
      expect(() => validatePushEndpoint(endpoint)).toThrow();
    }
  });

  it('persists in-app and enabled channel rows in the transaction and returns delivery jobs', async () => {
    const { tx, notificationUpsert, pushCount } = txMock();
    const emailQueue = { add: vi.fn() };
    const pushQueue = { add: vi.fn() };
    const dispatch = new NotificationDispatchService(emailQueue as never, pushQueue as never);
    const service = new NotificationEventService({} as never, dispatch);

    const jobs = await service.create(tx, {
      tenantId: TENANT_ID,
      recipients: [{ userId: USER_ID, email: 'user@example.test', locale: 'hi', notificationPrefs: { email: false } }],
      type: 'task_assigned',
      payload: { taskId: 'task-1' },
      dedupeKey: 'task:task-1:assigned',
    });

    expect(notificationUpsert).toHaveBeenCalledTimes(2);
    expect(pushCount).toHaveBeenCalledWith({ where: { userId: USER_ID } });
    expect(jobs).toEqual([{ tenantId: TENANT_ID, notificationId: 'notification-PUSH', channel: 'PUSH' }]);
    expect(emailQueue.add).not.toHaveBeenCalled();
    expect(pushQueue.add).not.toHaveBeenCalled();
  });

  it('ignores channel preferences for security/compliance notices and avoids push without a subscription', async () => {
    const { tx, notificationUpsert, pushCount } = txMock();
    pushCount.mockResolvedValue(0);
    const service = new NotificationEventService({} as never, {} as never);

    const jobs = await service.create(tx, {
      tenantId: TENANT_ID,
      recipients: [{ userId: USER_ID, email: 'user@example.test', locale: 'en', notificationPrefs: { email: false, push: false } }],
      type: 'regularization_pending',
      payload: {},
      dedupeKey: 'regularization:1:pending',
      securityOrCompliance: true,
    });

    expect(notificationUpsert).toHaveBeenCalledTimes(2);
    expect(notificationUpsert.mock.calls.map((call) => (call[0] as { create: { channel: string } }).create.channel)).toEqual(['IN_APP', 'EMAIL']);
    expect(jobs).toEqual([{ tenantId: TENANT_ID, notificationId: 'notification-EMAIL', channel: 'EMAIL' }]);
  });

  it('queues jobs with retries and swallows queue outages for recovery sweep', async () => {
    const email = { add: vi.fn().mockRejectedValue(new Error('redis offline')) };
    const push = { add: vi.fn() };
    const service = new NotificationDispatchService(email as never, push as never);
    const jobs: DeliveryJob[] = [{ tenantId: TENANT_ID, notificationId: 'notification-1', channel: 'EMAIL' }];

    await expect(service.dispatch(TENANT_ID, jobs)).resolves.toBeUndefined();
    expect(email.add).toHaveBeenCalledWith('deliver', jobs[0], expect.objectContaining({
      jobId: 'notification-notification-1', attempts: 5, backoff: { type: 'exponential', delay: 5_000 },
    }));
  });
});
