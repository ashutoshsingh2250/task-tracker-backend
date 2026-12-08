import { Injectable } from '@nestjs/common';
import type { Queue as BullQueue } from 'bullmq';
import type { Prisma } from '../generated/prisma/client.js';
import type { AuthContext } from '../auth/auth-context.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { RequestValidationError } from '../common/problems.js';

export interface DeliveryJob {
  tenantId: string;
  notificationId: string;
  channel: 'EMAIL' | 'PUSH';
}

export const EMAIL_NOTIFICATION_QUEUE = 'notifications-email';
export const PUSH_NOTIFICATION_QUEUE = 'notifications-push';
export const NOTIFICATION_RECOVERY_QUEUE = 'notifications-recovery';

@Injectable()
export class NotificationDispatchService {
  constructor(private readonly email: BullQueue<DeliveryJob>, private readonly push: BullQueue<DeliveryJob>) {}

  async dispatch(_tenantId: string, jobs: readonly DeliveryJob[]): Promise<void> {
    for (const job of jobs) {
      const queue = job.channel === 'EMAIL' ? this.email : this.push;
      try {
        await queue.add('deliver', job, {
          jobId: `notification-${job.notificationId}`,
          attempts: 5,
          backoff: { type: 'exponential', delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: { age: 7 * 24 * 3600 },
        });
      } catch {
        // The notification row is durable; the worker's recovery sweep retries it.
      }
    }
  }
}

type TemplatePayload = Prisma.InputJsonObject;

export function channelEnabled(prefs: unknown, channel: 'EMAIL' | 'PUSH'): boolean {
  if (prefs === null || typeof prefs !== 'object' || Array.isArray(prefs)) return true;
  const value = (prefs as Record<string, unknown>)[channel.toLowerCase()];
  return value !== false;
}

@Injectable()
export class NotificationEventService {
  constructor(private readonly prisma: PrismaService, private readonly dispatch: NotificationDispatchService) {}

  /** Inserts per-channel notifications transactionally; callers dispatch the returned jobs after commit. */
  async create(tx: TenantTransaction, input: {
    tenantId: string;
    recipients: readonly { userId: string; email: string; locale: string; notificationPrefs: unknown }[];
    type: string;
    payload: TemplatePayload;
    dedupeKey: string;
    securityOrCompliance?: boolean;
    channels?: readonly ('EMAIL' | 'PUSH')[];
  }): Promise<DeliveryJob[]> {
    const jobs: DeliveryJob[] = [];
    for (const recipient of input.recipients) {
      const inAppKey = `${input.dedupeKey}:${recipient.userId}:IN_APP`;
      await tx.notification.upsert({
        where: { tenantId_dedupeKey: { tenantId: input.tenantId, dedupeKey: inAppKey } },
        create: { tenantId: input.tenantId, userId: recipient.userId, type: input.type, channel: 'IN_APP', payload: { ...input.payload, locale: recipient.locale }, status: 'SENT', sentAt: new Date(), eventKey: inAppKey, dedupeKey: inAppKey },
        update: {},
      });
      for (const channel of input.channels ?? ['EMAIL', 'PUSH']) {
        if (!input.securityOrCompliance && !channelEnabled(recipient.notificationPrefs, channel)) continue;
        if (channel === 'PUSH') {
          const count = await tx.pushSubscription.count({ where: { userId: recipient.userId } });
          if (count === 0) continue;
        }
        const eventKey = `${input.dedupeKey}:${recipient.userId}:${channel}`;
        const row = await tx.notification.upsert({
          where: { tenantId_dedupeKey: { tenantId: input.tenantId, dedupeKey: eventKey } },
          create: { tenantId: input.tenantId, userId: recipient.userId, type: input.type, channel, payload: { ...input.payload, locale: recipient.locale }, dedupeKey: eventKey, eventKey },
          update: {},
          select: { id: true, status: true },
        });
        if (row.status !== 'SENT') jobs.push({ tenantId: input.tenantId, notificationId: row.id, channel });
      }
    }
    return jobs;
  }

  dispatchAfterCommit(tenantId: string, jobs: readonly DeliveryJob[]): Promise<void> {
    return this.dispatch.dispatch(tenantId, jobs);
  }
}

export function validatePushEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new RequestValidationError([{ field: 'endpoint', messages: ['Must be an HTTPS endpoint.'] }]);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new RequestValidationError([{ field: 'endpoint', messages: ['Must be an HTTPS endpoint.'] }]);
  }
  return url.toString();
}

export function contextFor(ctx: AuthContext): { tenantId: string; userId: string } {
  return { tenantId: ctx.tenantId, userId: ctx.userId };
}
