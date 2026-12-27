import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { addDays, localDate } from '../common/timezone.js';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { auditSnapshot } from './attendance-common.js';
import {
  activeOnDate,
  computeAttendanceDay,
  dayCloseAt,
  dayFinalizesAt,
  type DayPunch,
  type DayResult,
  effectiveDayPunches,
  fullDayLeaveCovers,
  type ShiftTiming,
} from './attendance-day.js';
import { type AttendancePolicy, defaultAttendancePolicy, resolveAttendancePolicy, siteOverrides, tenantPolicyOverrides } from './attendance-policy.js';
import { fromDateColumn } from './attendance-rules.js';
import { type DayRecord, daySnapshot, type PunchRecord, PunchRepository, punchWorkDate } from './punch.repository.js';
import { type DayCandidate, RecomputeRepository, type RecomputeRequestRow } from './recompute.repository.js';

export const ATTENDANCE_RECOMPUTE_QUEUE = 'attendance-recompute';
export const RECOMPUTE_SWEEP_EVERY_MS = 5 * 60_000;

/** Ids and a date only; the worker reads the punches. */
export interface RecomputeJob {
  tenantId: string;
  userId: string;
  workDate: string;
}

/** Works through a tenant's stored recompute requests. Only a nudge: the sweep does the same. */
export interface DrainJob {
  tenantId: string;
}

const JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 5_000 },
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 3600 },
} as const;

const DISPATCH_TIMEOUT_MS = 2_000;

/** User-dates recomputed per transaction while working through a recompute request. */
export const REQUEST_CHUNK_DAYS = 200;
/** Request chunks one drain handles before yielding; the next drain or sweep goes on. */
const DRAIN_MAX_CHUNKS = 50;
const REQUEST_TX_TIMEOUT_MS = 60_000;

/** Hands day recomputes to the worker. Tests replace it to record or fail. */
export abstract class RecomputeDispatcher {
  abstract dispatch(job: RecomputeJob): Promise<void>;
  abstract drain(job: DrainJob): Promise<void>;
}

@Injectable()
export class QueueRecomputeDispatcher extends RecomputeDispatcher {
  constructor(@InjectQueue(ATTENDANCE_RECOMPUTE_QUEUE) private readonly queue: Queue<RecomputeJob | DrainJob>) {
    super();
  }

  dispatch(job: RecomputeJob): Promise<void> {
    return this.add('recompute', { tenantId: job.tenantId, userId: job.userId, workDate: job.workDate });
  }

  /** One waiting drain per tenant is enough, so the job id dedupes. */
  drain(job: DrainJob): Promise<void> {
    return this.add('drain', { tenantId: job.tenantId }, `drain-${job.tenantId}`);
  }

  /**
   * While Redis is down, BullMQ holds the add until it reconnects. The change is already saved, so stop waiting
   * after DISPATCH_TIMEOUT_MS; the sweep does the work if the add never lands.
   */
  private async add(name: string, data: RecomputeJob | DrainJob, jobId?: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Queue did not accept the job within ${DISPATCH_TIMEOUT_MS} ms`)), DISPATCH_TIMEOUT_MS);
    });
    const added = this.queue.add(name, data, jobId ? { ...JOB_OPTIONS, jobId } : JOB_OPTIONS);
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
  closesAt: Date;
  policy: AttendancePolicy;
  /** The punches the day is computed from (effectiveDayPunches). */
  punches: DayPunch[];
  /** Every counted punch of the date, superseded ones included. */
  punchCount: number;
  active: boolean;
  result: DayResult;
  stored: DayRecord | null;
}

export type RecomputeOutcome = 'stored' | 'unchanged' | 'not-recorded' | 'finalized';

export interface SweepReport {
  stale: number;
  requests: number;
  absences: number;
  finalized: number;
}

/**
 * Computes attendance days. The punch endpoint evaluates without storing; the worker stores. A day keeps the
 * shift timing it was first computed with (docs/DECISIONS.md, "Shift edits apply going forward"), and a
 * finalized day is never recomputed.
 */
@Injectable()
export class AttendanceDayService {
  private readonly logger = new Logger(AttendanceDayService.name);
  private readonly defaults: AttendancePolicy;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: PunchRepository,
    private readonly requests: RecomputeRepository,
    private readonly clock: Clock,
    @Inject(ENV) env: Env,
  ) {
    this.defaults = defaultAttendancePolicy(env);
  }

  async evaluate(tx: TenantTransaction, tenantId: string, userId: string, workDate: string): Promise<DayEvaluation> {
    const stored = await this.repo.findDay(tx, userId, workDate);
    const punches = await this.repo.dayPunches(tx, userId, workDate);
    const { siteId, timezone } = await this.repo.daySite(tx, userId, workDate);
    const shift = await this.shiftFor(tx, userId, workDate, stored);
    const policy = await this.policyFor(tx, tenantId, siteId);
    const effective = effectiveDayPunches(punches);
    const closesAt = dayCloseAt(workDate, timezone, shift, policy.dayCloseBufferMinutes, effective.find((p) => p.type === 'IN')?.occurredAt);
    const { leaves, rejectedOnReview, ...context } = await this.repo.dayContext(tx, userId, workDate, siteId);
    const periods = await this.repo.activePeriods(tx, userId);
    const active = activeOnDate(
      periods.map((period) => ({ startedOn: localDate(period.startedAt, timezone), endedOn: period.endedAt ? localDate(period.endedAt, timezone) : null })),
      workDate,
    );
    const result = computeAttendanceDay({
      workDate,
      timezone,
      punches: effective,
      shift,
      ...context,
      onLeave: leaves.some((leave) => fullDayLeaveCovers(leave, workDate)),
      closed: this.clock.now().getTime() >= closesAt.getTime(),
      active,
      rejectedOnReview: rejectedOnReview && effective.every((punch) => punch.regularizationRequestId === null),
    });
    return { workDate, timezone, siteId, shift, closesAt, policy, punches: effective, punchCount: punches.length, active, result, stored };
  }

  /** When a work date closes; until then a check-in toward it stays open. */
  async closesAt(tx: TenantTransaction, tenantId: string, userId: string, workDate: string): Promise<Date> {
    const stored = await this.repo.findDay(tx, userId, workDate);
    const { siteId, timezone } = await this.repo.daySite(tx, userId, workDate);
    const shift = await this.shiftFor(tx, userId, workDate, stored);
    const policy = await this.policyFor(tx, tenantId, siteId);
    const firstIn = shift?.flexWindowMinutes != null
      ? effectiveDayPunches(await this.repo.dayPunches(tx, userId, workDate)).find((p) => p.type === 'IN')?.occurredAt
      : null;
    return dayCloseAt(workDate, timezone, shift, policy.dayCloseBufferMinutes, firstIn);
  }

  /**
   * The user's last counted device punch and, when it is a check-in, when its work date closes: what
   * hasOpenSession decides "checked in" from. The punch state check and the live board both use it, so they
   * agree. fallbackTimezone dates a punch stored without a work date.
   */
  async sessionState(tx: TenantTransaction, tenantId: string, userId: string, fallbackTimezone: string): Promise<{ last: PunchRecord | null; closesAt: Date | null }> {
    const last = await this.repo.lastCounted(tx, userId);
    const closesAt = last?.type === 'IN' ? await this.closesAt(tx, tenantId, userId, punchWorkDate(last, fallbackTimezone)) : null;
    return { last, closesAt };
  }

  /**
   * Computes the day and stores it, in the caller's transaction, auditing a change as SYSTEM. A finalized
   * day is left as it is; so is a stored day the rules would no longer record (docs/DECISIONS.md).
   */
  async recomputeIn(tx: TenantTransaction, tenantId: string, userId: string, workDate: string): Promise<RecomputeOutcome> {
    return (await this.store(tx, tenantId, userId, workDate)).outcome;
  }

  /**
   * Recomputes the day after a regularization approval, in the approval's transaction: the only recompute
   * of a finalized day, which is then finalized again (docs/DECISIONS.md, "Regularization requests and
   * approval"). Returns the row as it now is.
   */
  async applyRegularization(tx: TenantTransaction, tenantId: string, userId: string, workDate: string, requestId: string): Promise<DayRecord | null> {
    return this.reapply(tx, tenantId, userId, workDate, { regularizationRequestId: requestId }, {});
  }

  /**
   * Recomputes the day after a reviewer rejects one of its punches, in the review's transaction, with the
   * same single exception for a finalized day as a regularization approval. A stored row is rewritten even
   * when the rules would no longer store the day (its only check-in was rejected on an open day, for
   * example), so it never shows a punch that no longer counts (docs/DECISIONS.md, "Attendance views and
   * flagged-punch review").
   */
  async applyPunchRejection(tx: TenantTransaction, tenantId: string, userId: string, workDate: string, reviewId: string): Promise<DayRecord | null> {
    return this.reapply(tx, tenantId, userId, workDate, { punchReviewId: reviewId }, { rewriteStored: true });
  }

  private async reapply(
    tx: TenantTransaction,
    tenantId: string,
    userId: string,
    workDate: string,
    cause: Record<string, string>,
    options: { rewriteStored?: boolean },
  ): Promise<DayRecord | null> {
    const { day, row } = await this.store(tx, tenantId, userId, workDate, { ...options, reopenFinalized: true });
    if (!row || !day.stored?.finalizedAt) {
      return row;
    }
    const saved = await this.repo.finalizeDay(tx, row.id, this.clock.now());
    await writeAudit(tx, {
      tenantId,
      actorType: 'SYSTEM',
      action: 'attendance_day.finalized',
      entityType: 'AttendanceDay',
      entityId: saved.id,
      before: auditSnapshot(dayView(day.stored)),
      after: auditSnapshot({ userId, ...dayView(saved), ...cause }),
      meta: {},
    });
    return saved;
  }

  /** recomputeIn, also returning the evaluation and the row as it now is. */
  private async store(
    tx: TenantTransaction,
    tenantId: string,
    userId: string,
    workDate: string,
    options: { reopenFinalized?: boolean; rewriteStored?: boolean } = {},
  ): Promise<{ outcome: RecomputeOutcome; day: DayEvaluation; row: DayRecord | null }> {
    await this.repo.lockDay(tx, userId, workDate);
    const day = await this.evaluate(tx, tenantId, userId, workDate);
    if (day.stored?.finalizedAt && !options.reopenFinalized) {
      return { outcome: 'finalized', day, row: day.stored };
    }
    if (!day.result.record && !(options.rewriteStored && day.stored)) {
      return { outcome: 'not-recorded', day, row: day.stored };
    }
    const before = day.stored ? dayView(day.stored) : null;
    const saved = await this.repo.upsertDay(
      tx,
      { tenantId, userId, workDate },
      { ...day.result, punchCount: day.punchCount, computedAt: this.clock.now() },
      day.shift,
    );
    const after = dayView(saved);
    if (JSON.stringify(before) === JSON.stringify(after)) {
      return { outcome: 'unchanged', day, row: saved };
    }
    await writeAudit(tx, {
      tenantId,
      actorType: 'SYSTEM',
      action: 'attendance_day.computed',
      entityType: 'AttendanceDay',
      entityId: saved.id,
      before: before ? auditSnapshot(before) : undefined,
      after: auditSnapshot({ userId, ...after }),
      meta: {},
    });
    return { outcome: 'stored', day, row: saved };
  }

  /** Runs in the worker: one day per job. */
  recompute(job: RecomputeJob): Promise<RecomputeOutcome> {
    return this.prisma.withTenant(job.tenantId, (tx) => this.recomputeIn(tx, job.tenantId, job.userId, job.workDate));
  }

  /**
   * Works through the tenant's stored recompute requests, a bounded chunk of user-dates per transaction.
   * Returns how many chunks it handled.
   */
  async drainRequests(tenantId: string): Promise<number> {
    let chunks = 0;
    while (chunks < DRAIN_MAX_CHUNKS) {
      const progressed = await this.prisma.withTenant(
        tenantId,
        async (tx) => {
          const request = await this.requests.lockNextRequest(tx);
          if (!request) {
            return false;
          }
          await this.processRequestChunk(tx, tenantId, request);
          return true;
        },
        { timeout: REQUEST_TX_TIMEOUT_MS },
      );
      if (!progressed) {
        break;
      }
      chunks += 1;
    }
    return chunks;
  }

  private async processRequestChunk(tx: TenantTransaction, tenantId: string, request: RecomputeRequestRow): Promise<void> {
    const dates = datesBetween(request.fromDate, request.toDate);
    if (request.userId) {
      for (const date of dates) {
        await this.recomputeIn(tx, tenantId, request.userId, date);
      }
      await this.requests.deleteRequest(tx, request.id);
      return;
    }
    const take = Math.max(1, Math.floor(REQUEST_CHUNK_DAYS / dates.length));
    const users = await this.requests.requestUsers(tx, request, take);
    for (const userId of users) {
      for (const date of dates) {
        await this.recomputeIn(tx, tenantId, userId, date);
      }
    }
    if (users.length < take) {
      await this.requests.deleteRequest(tx, request.id);
    } else {
      await this.requests.advanceRequest(tx, request.id, users[users.length - 1]);
    }
  }

  /**
   * Records each closed past day that has no row yet for users with a shift assignment: ABSENT on a working
   * day, or LEAVE, HOLIDAY, or WEEKOFF. The rules skip days before the user became active, after they were
   * deactivated, and not yet closed. One transaction per user; the unique (userId, workDate) and the day
   * lock make a second run a no-op. Returns how many days it stored.
   */
  async detectAbsences(tenantId: string): Promise<number> {
    const now = this.clock.now();
    let stored = 0;
    let cursor: string | null = null;
    for (;;) {
      const { users, days } = await this.prisma.withTenant(tenantId, (tx) => this.requests.absenceCandidates(tx, now, cursor));
      if (users.length === 0) {
        return stored;
      }
      for (const [userId, dates] of groupByUser(days)) {
        try {
          stored += await this.prisma.withTenant(
            tenantId,
            async (tx) => {
              let count = 0;
              for (const date of dates) {
                count += (await this.recomputeIn(tx, tenantId, userId, date)) === 'stored' ? 1 : 0;
              }
              return count;
            },
            { timeout: REQUEST_TX_TIMEOUT_MS },
          );
        } catch (error) {
          this.logger.error(`Absence detection failed for user ${userId}: ${(error as Error).message}`);
        }
      }
      cursor = users[users.length - 1];
    }
  }

  /**
   * Finalizes stored days older than their site's regularization window: one last recompute, then
   * finalizedAt, audited as SYSTEM. Returns how many days it finalized.
   */
  async finalizeDue(tenantId: string): Promise<number> {
    const now = this.clock.now();
    const latest = addDays(localDate(now, 'UTC'), -1);
    const policies = new Map<string, AttendancePolicy>();
    let finalized = 0;
    let after: DayCandidate | null = null;
    for (;;) {
      const batch = await this.prisma.withTenant(tenantId, async (tx) => {
        const candidates = await this.requests.finalizeCandidates(tx, latest, after);
        const due: DayCandidate[] = [];
        for (const day of candidates) {
          const key = day.siteId ?? '';
          let policy = policies.get(key);
          if (!policy) {
            policy = await this.policyFor(tx, tenantId, day.siteId);
            policies.set(key, policy);
          }
          const earliest = dayFinalizesAt(day.workDate, day.timezone, dayCloseAt(day.workDate, day.timezone, null, 0), policy.regularizationWindowDays);
          if (now.getTime() >= earliest.getTime()) {
            due.push(day);
          }
        }
        return { candidates, due };
      });
      for (const day of batch.due) {
        try {
          finalized += (await this.finalize(tenantId, day.userId, day.workDate)) ? 1 : 0;
        } catch (error) {
          this.logger.error(`Finalization failed for user ${day.userId} on ${day.workDate}: ${(error as Error).message}`);
        }
      }
      if (batch.candidates.length === 0) {
        return finalized;
      }
      after = batch.candidates[batch.candidates.length - 1];
    }
  }

  /**
   * Recomputes the day one last time and finalizes it, if it is due (also checked against its shift close).
   * A day with an open regularization request waits for the decision.
   */
  async finalize(tenantId: string, userId: string, workDate: string): Promise<boolean> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const { day, row } = await this.store(tx, tenantId, userId, workDate);
      const now = this.clock.now();
      if (!row || row.finalizedAt || row.status === 'REGULARIZATION_PENDING') {
        return false;
      }
      if (now.getTime() < dayFinalizesAt(workDate, day.timezone, day.closesAt, day.policy.regularizationWindowDays).getTime()) {
        return false;
      }
      const saved = await this.repo.finalizeDay(tx, row.id, now);
      await writeAudit(tx, {
        tenantId,
        actorType: 'SYSTEM',
        action: 'attendance_day.finalized',
        entityType: 'AttendanceDay',
        entityId: saved.id,
        after: auditSnapshot({ userId, ...dayView(saved) }),
        meta: {},
      });
      return true;
    });
  }

  /**
   * Runs in the worker on a schedule, for every active tenant: works through stored recompute requests,
   * recomputes recent days whose recompute was missed, records absences, and finalizes old days. Everything
   * it needs is in the database, so a Redis outage only delays it.
   */
  async sweep(): Promise<SweepReport> {
    const report: SweepReport = { stale: 0, requests: 0, absences: 0, finalized: 0 };
    for (const tenantId of await this.prisma.activeTenantIds()) {
      const tenant = await this.sweepTenant(tenantId);
      report.stale += tenant.stale;
      report.requests += tenant.requests;
      report.absences += tenant.absences;
      report.finalized += tenant.finalized;
    }
    if (report.stale + report.requests + report.absences + report.finalized > 0) {
      this.logger.log(
        `Recompute sweep: ${report.stale} stale days, ${report.requests} request chunks, ${report.absences} absence days, ${report.finalized} finalized days`,
      );
    }
    return report;
  }

  /** One tenant's part of the sweep. A failing step is logged and the next one still runs. */
  async sweepTenant(tenantId: string): Promise<SweepReport> {
    const report: SweepReport = { stale: 0, requests: 0, absences: 0, finalized: 0 };
    const today = localDate(this.clock.now(), 'UTC');
    await this.step(`requests for tenant ${tenantId}`, async () => {
      report.requests += await this.drainRequests(tenantId);
    });
    await this.step(`stale days for tenant ${tenantId}`, async () => {
      const stale = await this.prisma.withTenant(tenantId, (tx) => this.repo.staleDays(tx, today));
      for (const day of stale) {
        await this.step(`recompute for user ${day.userId} on ${day.workDate}`, async () => {
          await this.recompute({ tenantId, ...day });
          report.stale += 1;
        });
      }
    });
    await this.step(`absence detection for tenant ${tenantId}`, async () => {
      report.absences += await this.detectAbsences(tenantId);
    });
    await this.step(`finalization for tenant ${tenantId}`, async () => {
      report.finalized += await this.finalizeDue(tenantId);
    });
    return report;
  }

  private async step(what: string, run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.logger.error(`Recompute sweep failed (${what}): ${(error as Error).message}`);
    }
  }

  private async shiftFor(tx: TenantTransaction, userId: string, workDate: string, stored: DayRecord | null): Promise<ShiftTiming | null> {
    return (stored && daySnapshot(stored)) ?? (await this.repo.shiftsBetween(tx, userId, workDate, workDate)).get(workDate) ?? null;
  }

  /** The effective attendance policy for a site, or the tenant's when the day has no site. */
  private async policyFor(tx: TenantTransaction, tenantId: string, siteId: string | null): Promise<AttendancePolicy> {
    const { settings, site } = await this.repo.policySources(tx, tenantId, siteId);
    return resolveAttendancePolicy(this.defaults, tenantPolicyOverrides(settings), site ? siteOverrides(site) : {});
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
    reviewFlags: day.reviewFlags,
    finalizedAt: day.finalizedAt?.toISOString() ?? null,
    shift: daySnapshot(day),
  };
}

function datesBetween(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    dates.push(date);
  }
  return dates;
}

function groupByUser(days: readonly DayCandidate[]): Map<string, string[]> {
  const byUser = new Map<string, string[]>();
  for (const day of days) {
    byUser.set(day.userId, [...(byUser.get(day.userId) ?? []), day.workDate]);
  }
  return byUser;
}
