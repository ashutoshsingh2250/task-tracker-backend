import { Inject, Injectable, type OnApplicationBootstrap } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import type { Transporter } from 'nodemailer';
import type { Prisma } from '../generated/prisma/client.js';
import { Clock } from '../common/clock.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { toDateColumn } from '../attendance/attendance-rules.js';
import { localDate } from '../common/timezone.js';
import { exportObjectKey, REPORT_STORAGE, type ExportStorage } from './export-storage.js';
import { isReportType } from './reports.catalog.js';
import { buildReport } from './reports.formats.js';
import { ReportsQueries } from './reports-queries.js';
import { ReportsRepository } from './reports.repository.js';

export const REPORT_EXPORTS_QUEUE = 'report-exports';
export const REPORT_SWEEP_SCHEDULER = 'report-exports-sweep';
/** Every 15 minutes: a missed run is picked up by the next one, so the sweep stays cheap. */
export const REPORT_SWEEP_EVERY_MS = 15 * 60_000;
/** The worker's scheduled-report email sender, as the task reminder's is injected. */
export const SCHEDULED_REPORT_SENDER = Symbol('SCHEDULED_REPORT_SENDER');

export interface ExportJob {
  tenantId: string;
  exportId: string;
}

/** Emails a built scheduled report to its owner, with the file attached. */
export interface ScheduledReportSender {
  send(recipient: string, message: { locale: string; title: string; bytes: Buffer; contentType: string; extension: string }): Promise<void>;
}

/** The worker's scheduled-report email sender, built the way the task reminder's is (docs/DECISIONS.md, "Reports"). */
export function scheduledReportSender(transport: Transporter, from: string): ScheduledReportSender {
  return {
    async send(recipient, message) {
      const hindi = message.locale === 'hi';
      await transport.sendMail({
        from: { name: 'Task Tracker', address: from },
        to: recipient,
        subject: hindi ? `आपका scheduled report: ${message.title}` : `Your scheduled report: ${message.title}`,
        text: hindi ? `आपका scheduled report ${message.title} attached hai।` : `Your scheduled report ${message.title} is attached.`,
        attachments: [{ filename: `${slugOf(message.title)}.${message.extension}`, content: message.bytes, contentType: message.contentType }],
      });
    },
  };
}

/** Builds a report and uploads it, then moves the export row; and the scheduled-report sweep (PROJECT_SPEC.md Section 8.8). */
@Injectable()
export class ReportsWorkerService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: ReportsRepository,
    private readonly queries: ReportsQueries,
    private readonly clock: Clock,
    @Inject(REPORT_STORAGE) private readonly storage: ExportStorage,
  ) {}

  /** The worker's export step: claim a QUEUED export, build the file, upload it, and move the row. */
  async runExport(job: ExportJob): Promise<void> {
    await this.prisma.withTenant(job.tenantId, async (tx) => {
      if (!(await this.repo.claimForRunning(tx, job.exportId))) {
        return;
      }
      const row = await this.repo.findExport(tx, job.exportId);
      if (!row) {
        return;
      }
      if (!isReportType(row.reportType)) {
        await this.repo.markFailed(tx, row.id, 'unknown-report-type');
        return;
      }
      try {
        const userWhere = userWhereOf(row.scopeUserIds);
        const timezone = await this.tenantTimezone(tx, job.tenantId);
        const data = await this.queries.rowsFor(tx, job.tenantId, row.reportType, (row.params ?? {}) as Record<string, unknown>, userWhere, timezone, this.clock.now());
        const built = await buildReport(data, extensionOf(row.format));
        if (!this.storage.available) {
          throw new Error('export-storage-unavailable');
        }
        const key = exportObjectKey(job.tenantId, row.id, built.extension);
        await this.storage.upload(key, built.bytes, built.contentType);
        await this.repo.markReady(tx, row.id, key);
      } catch (error) {
        const safe = error instanceof Error ? error.name.slice(0, 100) : 'ExportError';
        await this.repo.markFailed(tx, row.id, safe);
      }
    });
  }

  /** The worker's scheduled-report sweep, across every active tenant (basic, Section 8.8). */
  async sweepSchedules(sender: ScheduledReportSender, now: Date = this.clock.now()): Promise<number> {
    let sent = 0;
    for (const tenantId of await this.prisma.activeTenantIds()) {
      try {
        sent += await this.sweepTenant(tenantId, sender, now);
      } catch {
        // The database keeps schedule state; the next sweep retries after a transient failure.
      }
    }
    return sent;
  }

  /** One tenant's due schedules: claim each, build the report, email it, and advance the next run. */
  private async sweepTenant(tenantId: string, sender: ScheduledReportSender, now: Date): Promise<number> {
    return this.prisma.withTenant(tenantId, async (tx) => {
      const timezone = await this.tenantTimezone(tx, tenantId);
      const runDate = toDateColumn(localDate(now, timezone));
      const due = await this.repo.dueSchedules(tx, now);
      let sent = 0;
      for (const schedule of due) {
        if (!isReportType(schedule.reportType)) {
          continue;
        }
        const nextRunAt = new Date(runDate.getTime() + schedule.intervalDays * 24 * 3_600_000);
        if (!(await this.repo.claimSchedule(tx, schedule.id, runDate, nextRunAt))) {
          continue;
        }
        const owner = await this.repo.scheduleOwner(tx, schedule.userId);
        if (!owner) {
          continue;
        }
        try {
          const userWhere = userWhereOf(schedule.scopeUserIds);
          const data = await this.queries.rowsFor(tx, tenantId, schedule.reportType, (schedule.params ?? {}) as Record<string, unknown>, userWhere, timezone, now);
          const built = await buildReport(data, extensionOf(schedule.format));
          await sender.send(owner.email, { locale: owner.locale, title: data.title, bytes: built.bytes, contentType: built.contentType, extension: built.extension });
          sent += 1;
        } catch {
          // The claim already advanced nextRunAt; the report simply did not send this interval.
        }
      }
      return sent;
    });
  }

  private async tenantTimezone(tx: TenantTransaction, tenantId: string): Promise<string> {
    const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: tenantId }, select: { timezone: true } });
    return tenant.timezone;
  }
}

/** A worker's step on the report queue: build and upload an export, or run the scheduled-report sweep. */
@Processor(REPORT_EXPORTS_QUEUE, { concurrency: 5 })
export class ReportsExportProcessor extends WorkerHost {
  constructor(
    private readonly reportsWorker: ReportsWorkerService,
    @Inject(SCHEDULED_REPORT_SENDER) private readonly sender: ScheduledReportSender,
  ) {
    super();
  }

  async process(job: Job<ExportJob>): Promise<void> {
    if (job.name === 'sweep') {
      await this.reportsWorker.sweepSchedules(this.sender);
      return;
    }
    await this.reportsWorker.runExport(job.data);
  }
}

/** Worker entry point only: schedules the scheduled-report sweep. */
@Injectable()
export class ReportsExportScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(REPORT_EXPORTS_QUEUE) private readonly queue: Queue) {}

  onApplicationBootstrap(): void {
    void this.queue.upsertJobScheduler(REPORT_SWEEP_SCHEDULER, { every: REPORT_SWEEP_EVERY_MS }, { name: 'sweep', opts: { removeOnComplete: true, removeOnFail: 100 } }).catch(() => undefined);
  }
}

function extensionOf(format: string): 'csv' | 'xlsx' | 'pdf' {
  switch (format.toUpperCase()) {
    case 'XLSX':
      return 'xlsx';
    case 'PDF':
      return 'pdf';
    default:
      return 'csv';
  }
}

/** The persisted reports:read reach: null is the whole tenant, else the user ids. */
function userWhereOf(scopeUserIds: unknown): Prisma.UserWhereInput {
  const ids = Array.isArray(scopeUserIds) ? (scopeUserIds as string[]) : null;
  return ids === null ? {} : { id: { in: ids } };
}

function slugOf(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '') || 'report';
}