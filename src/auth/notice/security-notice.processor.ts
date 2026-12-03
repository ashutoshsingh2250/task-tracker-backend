import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { SECURITY_NOTICE_QUEUE, type SecurityNoticeJob, SecurityNoticeService } from './security-notice.js';

/** Worker entry point only. */
@Processor(SECURITY_NOTICE_QUEUE)
export class SecurityNoticeProcessor extends WorkerHost {
  constructor(private readonly notices: SecurityNoticeService) {
    super();
  }

  async process(job: Job<SecurityNoticeJob>): Promise<void> {
    await this.notices.deliver(job.data);
  }
}
