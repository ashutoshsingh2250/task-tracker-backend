import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { LeaveAccrualService } from './leave-accrual.service.js';

export const LEAVE_ACCRUAL_QUEUE = 'leave-accrual';
export const LEAVE_ACCRUAL_SWEEP_SCHEDULER = 'leave-accrual-sweep';
/** Every 15 minutes: a missed run is picked up by the next one, so the sweep stays cheap. */
export const LEAVE_ACCRUAL_SWEEP_EVERY_MS = 15 * 60_000;

/** Worker entry point only: credits the leave balances of every active tenant. */
@Processor(LEAVE_ACCRUAL_QUEUE, { concurrency: 1 })
export class LeaveAccrualProcessor extends WorkerHost {
  constructor(private readonly accrual: LeaveAccrualService) {
    super();
  }

  async process(job: Job): Promise<void> {
    if (job.name === 'sweep') {
      await this.accrual.sweep();
    }
  }
}

/** Worker entry point only: schedules the accrual sweep. */
@Injectable()
export class LeaveAccrualScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(LEAVE_ACCRUAL_QUEUE) private readonly queue: Queue) {}

  onApplicationBootstrap(): void {
    void this.queue.upsertJobScheduler(LEAVE_ACCRUAL_SWEEP_SCHEDULER, { every: LEAVE_ACCRUAL_SWEEP_EVERY_MS }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 100 } }).catch(() => undefined);
  }
}
