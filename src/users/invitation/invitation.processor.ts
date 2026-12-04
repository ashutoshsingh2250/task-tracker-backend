import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  INVITATION_CONCURRENCY,
  INVITATION_RATE_MAX,
  INVITATION_RATE_WINDOW_MS,
  type InvitationJob,
  InvitationService,
  USER_INVITATION_QUEUE,
} from './invitation.js';

/** Worker entry point only. */
@Processor(USER_INVITATION_QUEUE, {
  concurrency: INVITATION_CONCURRENCY,
  limiter: { max: INVITATION_RATE_MAX, duration: INVITATION_RATE_WINDOW_MS },
})
export class InvitationProcessor extends WorkerHost {
  constructor(private readonly invitations: InvitationService) {
    super();
  }

  async process(job: Job<InvitationJob>): Promise<void> {
    await this.invitations.deliver(job.data);
  }
}
