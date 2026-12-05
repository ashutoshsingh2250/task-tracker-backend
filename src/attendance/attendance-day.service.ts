import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { localDate } from '../common/timezone.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { auditSnapshot } from './attendance-common.js';
import { computeAttendanceDay, type DayResult, type ShiftTiming } from './attendance-day.js';
import { fromDateColumn } from './attendance-rules.js';
import { type DayRecord, daySnapshot, PunchRepository } from './punch.repository.js';

export const ATTENDANCE_RECOMPUTE_QUEUE = 'attendance-recompute';
export const RECOMPUTE_SWEEP_EVERY_MS = 5 * 60_000;

/** Ids and a date only; the worker reads the punches. */
export interface RecomputeJob {
  tenantId: string;
  userId: string;
  workDate: string;
}

const JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

const DISPATCH_TIMEOUT_MS = 2_000;

/** Hands day recomputes to the worker. Tests replace it to record or fail. */
export abstract class RecomputeDispatcher {
  abstract dispatch(job: RecomputeJob): Promise<void>;
}

@Injectable()
export class QueueRecomputeDispatcher extends RecomputeDispatcher {
  constructor(@InjectQueue(ATTENDANCE_RECOMPUTE_QUEUE) private readonly queue: Queue<RecomputeJob>) {
    super();
  }

  /**
   * While Redis is down, BullMQ holds the add until it reconnects. The punch is already saved, so stop waiting
   * after DISPATCH_TIMEOUT_MS; the sweep recomputes the day if the add never lands.
   */
  async dispatch(job: RecomputeJob): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Queue did not accept the job within ${DISPATCH_TIMEOUT_MS} ms`)), DISPATCH_TIMEOUT_MS);
    });
    const added = this.queue.add('recompute', { tenantId: job.tenantId, userId: job.userId, workDate: job.workDate }, JOB_OPTIONS);
    added.catch(() => undefined);
    try {
      await Promise.race([added, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface DayEvaluation {
  workDate: string;
  timezone: string;
  siteId: string | null;
  shift: ShiftTiming | null;
  punchCount: number;
  result: DayResult;
  stored: DayRecord | null;
}

/**
 * Computes attendance days. The punch endpoint evaluates without storing; the worker stores. A day keeps the
 * shift timing it was first computed with (docs/DECISIONS.md, "Shift edits apply going forward").
 */
@Injectable()
export class AttendanceDayService {
  private readonly logger = new Logger(AttendanceDayService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: PunchRepository,
    private readonly clock: Clock,
  ) {}

  async evaluate(tx: TenantTransaction, userId: string, workDate: string): Promise<DayEvaluation> {
    const stored = await this.repo.findDay(tx, userId, workDate);
    const punches = await this.repo.dayPunches(tx, userId, workDate);
    const { siteId, timezone } = await this.repo.daySite(tx, userId, workDate);
    const shift = (stored && daySnapshot(stored)) ?? (await this.repo.shiftsBetween(tx, userId, workDate, workDate)).get(workDate) ?? null;
    const context = await this.repo.dayContext(tx, userId, workDate, siteId);
    const result = computeAttendanceDay({ workDate, timezone, punches, shift, ...context });
    return { workDate, timezone, siteId, shift, punchCount: punches.length, result, stored };
  }

  /** Runs in the worker: computes the day and stores it, auditing a change as SYSTEM. */
  async recompute(job: RecomputeJob): Promise<void> {
    await this.prisma.withTenant(job.tenantId, async (tx) => {
      await this.repo.lockDay(tx, job.userId, job.workDate);
      const day = await this.evaluate(tx, job.userId, job.workDate);
      const before = day.stored ? dayView(day.stored) : null;
      const saved = await this.repo.upsertDay(
        tx,
        { tenantId: job.tenantId, userId: job.userId, workDate: job.workDate },
        { ...day.result, punchCount: day.punchCount, computedAt: this.clock.now() },
        day.shift,
      );
      const after = dayView(saved);
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        await writeAudit(tx, {
          tenantId: job.tenantId,
          actorType: 'SYSTEM',
          action: 'attendance_day.computed',
          entityType: 'AttendanceDay',
          entityId: saved.id,
          before: before ? auditSnapshot(before) : undefined,
          after: auditSnapshot({ userId: job.userId, ...after }),
          meta: {},
        });
      }
    });
  }

  /**
   * Runs in the worker on a schedule: recomputes recent days whose recompute was missed, in every active
   * tenant. Returns how many days it recomputed.
   */
  async sweep(): Promise<number> {
    let count = 0;
    for (const tenantId of await this.prisma.activeTenantIds()) {
      const today = localDate(this.clock.now(), 'UTC');
      const stale = await this.prisma.withTenant(tenantId, (tx) => this.repo.staleDays(tx, today));
      for (const day of stale) {
        try {
          await this.recompute({ tenantId, ...day });
          count += 1;
        } catch (error) {
          this.logger.error(`Recompute sweep failed for user ${day.userId} on ${day.workDate}: ${(error as Error).message}`);
        }
      }
    }
    if (count > 0) {
      this.logger.log(`Recompute sweep recomputed ${count} attendance days`);
    }
    return count;
  }
}

/** The stored fields of a day, as the audit and the API show them. */
export function dayView(day: DayRecord) {
  return {
    workDate: fromDateColumn(day.workDate),
    status: day.status,
    firstIn: day.firstIn?.toISOString() ?? null,
    lastOut: day.lastOut?.toISOString() ?? null,
    workedMinutes: day.workedMinutes,
    lateMinutes: day.lateMinutes,
    earlyOutMinutes: day.earlyOutMinutes,
    overtimeMinutes: day.overtimeMinutes,
    breakMinutes: day.breakMinutes,
    punchCount: day.punchCount,
    shift: daySnapshot(day),
  };
}
