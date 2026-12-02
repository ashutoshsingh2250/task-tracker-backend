import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { OTP_DELIVERY_QUEUE, type OtpDeliveryJob, OtpDeliveryService } from './otp-delivery.js';

/** Worker entry point only. Returns nothing, so the job record never holds the code. */
@Processor(OTP_DELIVERY_QUEUE)
export class OtpDeliveryProcessor extends WorkerHost {
  constructor(private readonly delivery: OtpDeliveryService) {
    super();
  }

  async process(job: Job<OtpDeliveryJob>): Promise<void> {
    await this.delivery.deliver(job.data);
  }
}
