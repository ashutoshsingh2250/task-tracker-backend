import { describe, expect, it, vi } from 'vitest';
import type { PrismaService, TenantTransaction } from '../prisma/prisma.service.js';
import type { DeliveryJob } from './notification-delivery.js';
import {
  NotificationDeliveryProcessor,
  PushNotificationDeliveryProcessor,
  NotificationRecoveryProcessor,
  NotificationRecoveryScheduler,
  notificationRetryOptions,
  type NotificationSender,
} from './notification-delivery.processor.js';

const TENANT_ID = '6f1c2b0e-4d3a-4c1e-9b7a-2f8e5d6c4b3a';
const NOTIFICATION_ID = '8b6fbc4a-16ec-4a1e-9a35-c68c82e88c33';
const USER_ID = '70775dad-5466-4207-8730-9df209de75f7';

function harness() {
  const notificationUpdate = vi.fn().mockResolvedValue({ count: 1 });
  const pushSubscriptionDelete = vi.fn().mockResolvedValue({ count: 1 });
  const pushSubscriptionFind = vi.fn().mockResolvedValue([]);
  const userFind = vi.fn().mockResolvedValue({ locale: 'hi', email: 'person@example.test' });
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([{ id: NOTIFICATION_ID, userId: USER_ID, type: 'task_assigned', payload: {} }]),
    notification: { updateMany: notificationUpdate },
    user: { findFirst: userFind },
    pushSubscription: { findMany: pushSubscriptionFind, deleteMany: pushSubscriptionDelete },
  } as unknown as TenantTransaction;
  const prisma = { withTenant: vi.fn((_tenantId: string, fn: (client: TenantTransaction) => unknown) => Promise.resolve(fn(tx))) } as unknown as PrismaService;
  const emailSend = vi.fn((to: string, message: { subject: string; text: string }): Promise<void> => {
    void to;
    void message;
    return Promise.resolve();
  });
  const pushSend = vi.fn((subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, message: string): Promise<void> => {
    void subscription;
    void message;
    return Promise.resolve();
  });
  const sender: NotificationSender = { email: (...args) => emailSend(...args), push: (...args) => pushSend(...args) };
  const job = (channel: 'EMAIL' | 'PUSH'): DeliveryJob => ({ tenantId: TENANT_ID, notificationId: NOTIFICATION_ID, channel });
  return { tx, prisma, sender, job, notificationUpdate, pushSubscriptionDelete, pushSubscriptionFind, emailSend, pushSend };
}

describe('notification delivery processors', () => {
  it('configures bounded retries with exponential backoff', () => {
    expect(notificationRetryOptions).toEqual({ attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { age: 7 * 24 * 3600 } });
  });

  it('does not let queue errors from one recovered row block the next tenant sweep', async () => {
    const email = { add: vi.fn().mockRejectedValue(new Error('RedisUnavailable')) };
    const push = { add: vi.fn().mockResolvedValue(undefined) };
    const tx = {
      notification: { findMany: vi.fn().mockResolvedValue([{ id: NOTIFICATION_ID, channel: 'EMAIL' }, { id: USER_ID, channel: 'PUSH' }]) },
    } as unknown as TenantTransaction;
    const withTenant = vi.fn((_tenantId: string, fn: (client: TenantTransaction) => unknown) => Promise.resolve(fn(tx)));
    const prisma = {
      activeTenantIds: vi.fn().mockResolvedValue([TENANT_ID, USER_ID]),
      withTenant,
    } as unknown as PrismaService;
    const recovery = new NotificationRecoveryProcessor(prisma, email as never, push as never);
    await expect(recovery.process({ name: 'sweep' } as never)).resolves.toBeUndefined();
    expect(withTenant).toHaveBeenCalledTimes(2);
    expect(push.add).toHaveBeenCalledTimes(2);
  });

  it('uses a one-minute recovery scheduler', async () => {
    const queue = { upsertJobScheduler: vi.fn().mockResolvedValue(undefined) };
    const scheduler = new NotificationRecoveryScheduler(queue as never);
    await expect(scheduler.onApplicationBootstrap()).resolves.toBeUndefined();
    expect(queue.upsertJobScheduler).toHaveBeenCalledWith('notification-recovery-sweep', { every: 60_000 }, expect.objectContaining({ name: 'sweep' }));
  });

  it('sends email in the recipient locale and records sent status', async () => {
    const h = harness();
    const processor = new NotificationDeliveryProcessor(h.prisma, h.sender);
    await processor.process({ name: 'deliver', data: h.job('EMAIL') } as never);

    expect(h.emailSend).toHaveBeenCalledWith('person@example.test', {
      subject: 'आपको एक कार्य सौंपा गया है',
      text: 'आपको एक कार्य सौंपा गया है। इसे देखने के लिए Task Tracker खोलें।',
    });
    expect(h.notificationUpdate.mock.calls.at(-1)?.[0]).toMatchObject({ data: { status: 'SENT', lastError: null } });
  });

  it('records safe failure status and rethrows so BullMQ retries', async () => {
    const h = harness();
    h.emailSend.mockRejectedValue(new Error('SMTP failed'));
    const processor = new NotificationDeliveryProcessor(h.prisma, h.sender);

    await expect(processor.process({ name: 'deliver', data: h.job('EMAIL') } as never)).rejects.toThrow('SMTP failed');
    expect(h.notificationUpdate.mock.calls.at(-1)?.[0]).toMatchObject({ data: { status: 'FAILED', lastError: 'Error' } });
  });

  it('deletes expired push subscriptions and marks the notification sent', async () => {
    const h = harness();
    h.pushSubscriptionFind.mockResolvedValue([{ id: 'subscription-1', endpoint: 'https://push.example.test/1', p256dh: 'key', auth: 'auth' }]);
    h.pushSend.mockRejectedValue(Object.assign(new Error('gone'), { statusCode: 410 }));
    const processor = new PushNotificationDeliveryProcessor(h.prisma, h.sender);

    await processor.process({ name: 'deliver', data: h.job('PUSH') } as never);
    expect(h.pushSubscriptionDelete).toHaveBeenCalledWith({ where: { id: 'subscription-1' } });
    expect(h.notificationUpdate.mock.calls.at(-1)?.[0]).toMatchObject({ data: { status: 'SENT' } });
  });

  it('ignores jobs delivered to the wrong channel processor', async () => {
    const h = harness();
    const processor = new NotificationDeliveryProcessor(h.prisma, h.sender);
    await processor.process({ name: 'deliver', data: h.job('PUSH') } as never);
    expect(h.tx.$queryRaw).not.toHaveBeenCalled();
  });
});
