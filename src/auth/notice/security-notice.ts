import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Transporter } from 'nodemailer';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AuthRepository } from '../auth.repository.js';
import { renderSecurityNotice, type SecurityNoticeKind, type SecurityNoticeMessage } from './security-notice-messages.js';

export const SECURITY_NOTICE_QUEUE = 'security-notice';

/** Ids only, so no address or name sits in Redis. The worker looks the recipient up. */
export interface SecurityNoticeJob {
  tenantId: string;
  userId: string;
  kind: SecurityNoticeKind;
  occurredAt: string;
}

/** Sends account security notices. They ignore notification preferences (PROJECT_SPEC.md Section 8). */
export interface SecurityNoticeSender {
  send(recipient: string, message: SecurityNoticeMessage): Promise<void>;
}

export const SECURITY_NOTICE_SENDER = Symbol('SECURITY_NOTICE_SENDER');

export class EmailSecurityNoticeSender implements SecurityNoticeSender {
  constructor(
    private readonly transport: Transporter,
    private readonly from: string,
  ) {}

  async send(recipient: string, message: SecurityNoticeMessage): Promise<void> {
    const { subject, text } = renderSecurityNotice(message);
    await this.transport.sendMail({ from: { name: 'Task Tracker', address: this.from }, to: recipient, subject, text });
  }
}

/** Hands a notice to the worker. Tests replace it to deliver inline. */
export abstract class SecurityNoticeDispatcher {
  abstract dispatch(job: SecurityNoticeJob): Promise<void>;
}

@Injectable()
export class QueueSecurityNoticeDispatcher extends SecurityNoticeDispatcher {
  constructor(@InjectQueue(SECURITY_NOTICE_QUEUE) private readonly queue: Queue<SecurityNoticeJob>) {
    super();
  }

  async dispatch(job: SecurityNoticeJob): Promise<void> {
    await this.queue.add(job.kind, job, {
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: true,
      removeOnFail: { age: 24 * 3600 },
    });
  }
}

/** Runs in the worker: finds the user's address and language and sends the notice. */
@Injectable()
export class SecurityNoticeService {
  private readonly logger = new Logger(SecurityNoticeService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuthRepository,
    @Inject(SECURITY_NOTICE_SENDER) private readonly sender: SecurityNoticeSender,
  ) {}

  async deliver(job: SecurityNoticeJob): Promise<void> {
    const user = await this.prisma.withTenant(job.tenantId, (tx) => this.repo.findUserById(tx, job.userId));
    if (!user) {
      this.logger.warn(`Skipped ${job.kind} notice: user ${job.userId} not found`);
      return;
    }
    await this.sender.send(user.email, { kind: job.kind, locale: user.locale, occurredAt: new Date(job.occurredAt) });
    this.logger.log(`Sent ${job.kind} notice to user ${job.userId}`);
  }
}
