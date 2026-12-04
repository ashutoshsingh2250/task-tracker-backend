import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import type { Transporter } from 'nodemailer';
import { Clock } from '../../common/clock.js';
import { ENV } from '../../config/config.module.js';
import type { Env } from '../../config/env.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { UsersRepository } from '../users.repository.js';
import { type InvitationMessage, renderInvitation } from './invitation-messages.js';

export const USER_INVITATION_QUEUE = 'user-invitation';

/** How long an invitation lets an invited user set a password (docs/DECISIONS.md). */
export const INVITATION_TTL_DAYS = 7;

export function invitationExpiry(now: Date): Date {
  return new Date(now.getTime() + INVITATION_TTL_DAYS * 24 * 3600_000);
}

/** Ids only: no address, name, code, or password sits in Redis. The worker looks the invitee up. */
export interface InvitationJob {
  tenantId: string;
  userId: string;
}

export interface InvitationSender {
  send(recipient: string, message: InvitationMessage): Promise<void>;
}

export const INVITATION_SENDER = Symbol('INVITATION_SENDER');

export class EmailInvitationSender implements InvitationSender {
  constructor(
    private readonly transport: Transporter,
    private readonly from: string,
  ) {}

  async send(recipient: string, message: InvitationMessage): Promise<void> {
    const { subject, text } = renderInvitation(message);
    await this.transport.sendMail({ from: { name: 'Task Tracker', address: this.from }, to: recipient, subject, text });
  }
}

/** Jobs per Redis round trip when queueing many invitations, such as a 1000-row import (10 round trips). */
export const INVITATION_BULK_SIZE = 100;

/**
 * The worker sends at most this many invitations at once, and at most INVITATION_RATE_MAX per
 * INVITATION_RATE_WINDOW_MS, so a large import does not flood the SMTP relay (docs/DECISIONS.md).
 */
export const INVITATION_CONCURRENCY = 5;
export const INVITATION_RATE_MAX = 10;
export const INVITATION_RATE_WINDOW_MS = 1000;

const JOB_OPTIONS = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: { age: 24 * 3600 },
} as const;

/** Hands invitations to the worker. Tests replace it to deliver inline. */
export abstract class InvitationDispatcher {
  abstract dispatch(job: InvitationJob): Promise<void>;

  /** Queues several. Returns the jobs that could not be queued. */
  async dispatchMany(jobs: readonly InvitationJob[]): Promise<InvitationJob[]> {
    const failed: InvitationJob[] = [];
    for (const job of jobs) {
      await this.dispatch(job).catch(() => failed.push(job));
    }
    return failed;
  }
}

@Injectable()
export class QueueInvitationDispatcher extends InvitationDispatcher {
  constructor(@InjectQueue(USER_INVITATION_QUEUE) private readonly queue: Queue<InvitationJob>) {
    super();
  }

  async dispatch(job: InvitationJob): Promise<void> {
    await this.queue.add('invite', job, JOB_OPTIONS);
  }

  /** Bulk adds, in chunks, so queueing does not cost one Redis round trip per user. Sending is the worker's job. */
  async dispatchMany(jobs: readonly InvitationJob[]): Promise<InvitationJob[]> {
    const failed: InvitationJob[] = [];
    for (let start = 0; start < jobs.length; start += INVITATION_BULK_SIZE) {
      const chunk = jobs.slice(start, start + INVITATION_BULK_SIZE);
      await this.queue
        .addBulk(chunk.map((job) => ({ name: 'invite', data: { tenantId: job.tenantId, userId: job.userId }, opts: JOB_OPTIONS })))
        .catch(() => failed.push(...chunk));
    }
    return failed;
  }
}

/** Runs in the worker: sends the invitation if the user is still invited and the invitation has not expired. */
@Injectable()
export class InvitationService {
  private readonly logger = new Logger(InvitationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: UsersRepository,
    private readonly clock: Clock,
    @Inject(ENV) private readonly env: Env,
    @Inject(INVITATION_SENDER) private readonly sender: InvitationSender,
  ) {}

  async deliver(job: InvitationJob): Promise<void> {
    const invitee = await this.prisma.withTenant(job.tenantId, (tx) => this.repo.findInvitee(tx, job.userId));
    if (!invitee || invitee.status !== 'INVITED') {
      this.logger.warn(`Skipped invitation: user ${job.userId} is not invited`);
      return;
    }
    if (invitee.invitationExpiresAt && invitee.invitationExpiresAt <= this.clock.now()) {
      this.logger.warn(`Skipped invitation: the invitation for user ${job.userId} has expired`);
      return;
    }
    const signInUrl = new URL(`/t/${invitee.tenant.slug}/login`, this.env.APP_BASE_URL).toString();
    await this.sender.send(invitee.email, {
      locale: invitee.locale,
      tenantName: invitee.tenant.name,
      email: invitee.email,
      signInUrl,
      expiresAt: invitee.invitationExpiresAt,
    });
    this.logger.log(`Sent invitation to user ${job.userId}`);
  }
}
