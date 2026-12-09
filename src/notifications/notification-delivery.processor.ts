import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import type { Transporter } from 'nodemailer';
import * as webPush from 'web-push';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import { EMAIL_NOTIFICATION_QUEUE, NOTIFICATION_RECOVERY_QUEUE, PUSH_NOTIFICATION_QUEUE, type DeliveryJob } from './notification-delivery.js';
export const NOTIFICATION_SENDER = Symbol('NOTIFICATION_SENDER');
export const NOTIFICATION_RECOVERY_SCHEDULER = 'notification-recovery-sweep';
const RETRY_OPTIONS = { attempts: 5, backoff: { type: 'exponential', delay: 5_000 }, removeOnComplete: true, removeOnFail: { age: 7 * 24 * 3600 } } as const;
const SAFE_ERROR = /^[A-Za-z0-9_]{1,100}$/;
const TRANSLATIONS = {
  task_assigned: { en: { subject: 'A task was assigned to you', text: 'A task was assigned to you. Open Task Tracker to view it.' }, hi: { subject: 'आपको एक कार्य सौंपा गया है', text: 'आपको एक कार्य सौंपा गया है। इसे देखने के लिए Task Tracker खोलें।' } },
  task_completed: { en: { subject: 'A task was completed', text: 'A task you follow was completed. Open Task Tracker to view it.' }, hi: { subject: 'एक कार्य पूरा हुआ', text: 'आपके द्वारा अनुसरण किया जा रहा कार्य पूरा हुआ। इसे देखने के लिए Task Tracker खोलें।' } },
  task_watcher_added: { en: { subject: 'You are following a task', text: 'You are now following a task. Open Task Tracker to view it.' }, hi: { subject: 'आप अब एक कार्य का अनुसरण कर रहे हैं', text: 'आप अब एक कार्य का अनुसरण कर रहे हैं। इसे देखने के लिए Task Tracker खोलें।' } },
  task_mention: { en: { subject: 'You were mentioned in a task comment', text: 'You were mentioned in a task comment. Open Task Tracker to view it.' }, hi: { subject: 'कार्य टिप्पणी में आपका उल्लेख किया गया', text: 'कार्य टिप्पणी में आपका उल्लेख किया गया। इसे देखने के लिए Task Tracker खोलें।' } },
  task_overdue: { en: { subject: 'A task is overdue', text: 'A task is overdue. Open Task Tracker to view it.' }, hi: { subject: 'एक कार्य की समय सीमा बीत गई है', text: 'एक कार्य की समय सीमा बीत गई है। इसे देखने के लिए Task Tracker खोलें।' } },
  attendance_flagged: { en: { subject: 'A punch needs review', text: 'A punch needs review. Open Task Tracker to review it.' }, hi: { subject: 'एक पंच की समीक्षा आवश्यक है', text: 'एक पंच की समीक्षा आवश्यक है। इसे देखने के लिए Task Tracker खोलें।' } },
  regularization_pending: { en: { subject: 'An attendance correction needs review', text: 'An attendance correction needs review. Open Task Tracker to review it.' }, hi: { subject: 'उपस्थिति सुधार की समीक्षा आवश्यक है', text: 'उपस्थिति सुधार की समीक्षा आवश्यक है। इसे देखने के लिए Task Tracker खोलें।' } },
  regularization_decided: { en: { subject: 'Your attendance correction was decided', text: 'Your attendance correction was decided. Open Task Tracker to view it.' }, hi: { subject: 'आपके उपस्थिति सुधार पर निर्णय लिया गया', text: 'आपके उपस्थिति सुधार पर निर्णय लिया गया। इसे देखने के लिए Task Tracker खोलें।' } },
} as const;

export interface PushClient {
  sendNotification(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string, options?: Record<string, unknown>): Promise<unknown>;
  setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
}

export interface NotificationSender {
  email(to: string, message: { subject: string; text: string }): Promise<void>;
  push(subscription: { endpoint: string; keys: { p256dh: string; auth: string } }, message: string): Promise<void>;
}

@Processor(EMAIL_NOTIFICATION_QUEUE)
export class NotificationDeliveryProcessor extends WorkerHost {
  constructor(private readonly prisma: PrismaService, @Inject(NOTIFICATION_SENDER) private readonly sender: NotificationSender) {
    super();
  }

  process(job: Job<DeliveryJob>): Promise<void> {
    return deliverNotification(this.prisma, this.sender, job, 'EMAIL');
  }
}

@Processor(PUSH_NOTIFICATION_QUEUE)
export class PushNotificationDeliveryProcessor extends WorkerHost {
  constructor(private readonly prisma: PrismaService, @Inject(NOTIFICATION_SENDER) private readonly sender: NotificationSender) {
    super();
  }

  process(job: Job<DeliveryJob>): Promise<void> {
    return deliverNotification(this.prisma, this.sender, job, 'PUSH');
  }
}

async function deliverNotification(prisma: PrismaService, sender: NotificationSender, job: Job<DeliveryJob>, channel: 'EMAIL' | 'PUSH'): Promise<void> {
  const logger = new Logger('NotificationDeliveryProcessor');
  if (job.name !== 'deliver' || job.data.channel !== channel) return;
  const notification = await prisma.withTenant(job.data.tenantId, async (tx) => {
    const [row] = await tx.$queryRaw<{ id: string; userId: string; type: string; payload: unknown }[]>`
      UPDATE notifications SET status = 'PENDING', attempts = attempts + 1, "updatedAt" = now()
      WHERE id = ${job.data.notificationId}::uuid AND channel = ${job.data.channel}::"NotificationChannel" AND status IN ('PENDING', 'FAILED')
      RETURNING id::text AS id, "userId"::text AS "userId", type, payload`;
    return row ?? null;
  });
  if (!notification) return;
  try {
    const payload = typeof notification.payload === 'object' && notification.payload !== null ? notification.payload as Record<string, unknown> : {};
    const recipientLocale = await prisma.withTenant(job.data.tenantId, (tx) => tx.user.findFirst({ where: { id: notification.userId }, select: { locale: true } }));
    const locale = payload.locale === 'hi' || (payload.locale !== 'en' && recipientLocale?.locale === 'hi') ? 'hi' : 'en';
    const template = TRANSLATIONS[notification.type as keyof typeof TRANSLATIONS]?.[locale] ?? TRANSLATIONS.task_assigned[locale];
    if (channel === 'EMAIL') {
      const recipient = await prisma.withTenant(job.data.tenantId, (tx) => tx.user.findFirst({ where: { id: notification.userId, status: 'ACTIVE' }, select: { email: true } }));
      if (!recipient) throw new Error('RecipientUnavailable');
      await sender.email(recipient.email, template);
    } else {
      const subscriptions = await prisma.withTenant(job.data.tenantId, (tx) => tx.pushSubscription.findMany({ where: { userId: notification.userId }, select: { id: true, endpoint: true, p256dh: true, auth: true } }));
      let deliveryError: unknown;
      for (const subscription of subscriptions) {
        try {
          await sender.push({ endpoint: subscription.endpoint, keys: { p256dh: subscription.p256dh, auth: subscription.auth } }, JSON.stringify({ title: template.subject, body: template.text, url: '/notifications' }));
        } catch (error) {
          const statusCode = (error as { statusCode?: number })?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            await prisma.withTenant(job.data.tenantId, (tx) => tx.pushSubscription.deleteMany({ where: { id: subscription.id } }));
            continue;
          }
          deliveryError ??= error;
        }
      }
      if (deliveryError instanceof Error) throw deliveryError;
      if (deliveryError !== undefined) throw new Error('PushDeliveryError');
    }
    await prisma.withTenant(job.data.tenantId, (tx) => tx.notification.updateMany({ where: { id: notification.id, status: 'PENDING' }, data: { status: 'SENT', sentAt: new Date(), lastError: null } }).then(() => undefined));
  } catch (error) {
    const name = error instanceof Error && SAFE_ERROR.test(error.name) ? error.name : 'DeliveryError';
    await prisma.withTenant(job.data.tenantId, (tx) => tx.notification.updateMany({ where: { id: notification.id, status: 'PENDING' }, data: { status: 'FAILED', lastError: name } }).then(() => undefined));
    logger.warn(`Notification ${notification.id} delivery failed (${channel}, ${name})`);
    throw error;
  }
}

@Processor(NOTIFICATION_RECOVERY_QUEUE, { concurrency: 1 })
export class NotificationRecoveryProcessor extends WorkerHost {
  constructor(private readonly prisma: PrismaService, @InjectQueue(EMAIL_NOTIFICATION_QUEUE) private readonly email: Queue<DeliveryJob>, @InjectQueue(PUSH_NOTIFICATION_QUEUE) private readonly push: Queue<DeliveryJob>) { super(); }

  async process(job: Job): Promise<void> {
    if (job.name !== 'sweep') return;
    for (const tenantId of await this.prisma.activeTenantIds()) {
      const rows = await this.prisma.withTenant(tenantId, (tx) => tx.notification.findMany({ where: { channel: { in: ['EMAIL', 'PUSH'] }, status: { in: ['PENDING', 'FAILED'] } }, orderBy: { createdAt: 'asc' }, take: 100, select: { id: true, channel: true } }));
      for (const row of rows) {
        const channel = row.channel === 'EMAIL' ? 'EMAIL' : row.channel === 'PUSH' ? 'PUSH' : null;
        if (!channel) continue;
        const queue = channel === 'EMAIL' ? this.email : this.push;
        await queue.add('deliver', { tenantId, notificationId: row.id, channel }, { ...RETRY_OPTIONS, jobId: `notification-${row.id}` }).catch(() => undefined);
      }
    }
  }
}

@Injectable()
export class NotificationRecoveryScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(NOTIFICATION_RECOVERY_QUEUE) private readonly queue: Queue) {}
  onApplicationBootstrap(): Promise<void> {
    return this.queue.upsertJobScheduler(NOTIFICATION_RECOVERY_SCHEDULER, { every: 60_000 }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 100 } }).then(() => undefined).catch(() => undefined);
  }
}

export function notificationSmtpSender(transport: Transporter, from: string): NotificationSender {
  return {
    email: (to, message) => transport.sendMail({ from: { name: 'Task Tracker', address: from }, to, subject: message.subject, text: message.text }).then(() => undefined),
    push: (subscription, message) => webPush.sendNotification(subscription, message).then(() => undefined),
  };
}

export const notificationPushClient = webPush as unknown as PushClient;

export function configurePush(env: Env, secrets: Secrets, client: PushClient) {
  if (!env.WEB_PUSH_VAPID_PUBLIC_KEY || !env.WEB_PUSH_VAPID_SUBJECT || !secrets.webPushVapidPrivateKey) return { available: false as const, publicKey: null };
  client.setVapidDetails(env.WEB_PUSH_VAPID_SUBJECT, env.WEB_PUSH_VAPID_PUBLIC_KEY, secrets.webPushVapidPrivateKey);
  return { available: true as const, publicKey: env.WEB_PUSH_VAPID_PUBLIC_KEY };
}

export const notificationRetryOptions = RETRY_OPTIONS;
