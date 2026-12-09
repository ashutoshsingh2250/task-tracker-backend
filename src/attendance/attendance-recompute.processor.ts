import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import {
  ATTENDANCE_RECOMPUTE_QUEUE,
  AttendanceDayService,
  type DrainJob,
  RECOMPUTE_SWEEP_EVERY_MS,
  type RecomputeJob,
} from './attendance-day.service.js';

export const RECOMPUTE_SWEEP_SCHEDULER = 'attendance-recompute-sweep';

/** Worker entry point only: recomputes one day per job, works through stored requests, and runs the scheduled sweep. */
@Processor(ATTENDANCE_RECOMPUTE_QUEUE, { concurrency: 5 })
export class AttendanceRecomputeProcessor extends WorkerHost {
  constructor(private readonly days: AttendanceDayService) {
    super();
  }

  async process(job: Job<RecomputeJob | DrainJob>): Promise<void> {
    if (job.name === 'sweep') {
      await this.days.sweep();
      return;
    }
    if (job.name === 'drain') {
      await this.days.drainRequests(job.data.tenantId);
      return;
    }
    await this.days.recompute(job.data as RecomputeJob);
  }
}

/** Worker entry point only: schedules the sweep that catches recomputes missed while Redis was down. */
@Injectable()
export class RecomputeSweepScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(ATTENDANCE_RECOMPUTE_QUEUE) private readonly queue: Queue) {}

  onApplicationBootstrap(): void {
    void this.queue.upsertJobScheduler(RECOMPUTE_SWEEP_SCHEDULER, { every: RECOMPUTE_SWEEP_EVERY_MS }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 100 } }).catch(() => undefined);
  }
}
