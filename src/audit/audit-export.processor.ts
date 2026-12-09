import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import type { Job, Queue } from 'bullmq';
import { PrismaService } from '../prisma/prisma.service.js';
import { REPORT_STORAGE, type ExportStorage } from '../reports/export-storage.js';
import { AuditRepository, type AuditFilters } from './audit-read.repository.js';
import { auditView } from './audit.service.js';

export const AUDIT_EXPORTS_QUEUE = 'audit-exports';
export const AUDIT_EXPORTS_SCHEDULER = 'audit-exports-recovery';
export const AUDIT_EXPORT_SWEEP_MS = 60_000;

export interface AuditExportJob { tenantId: string; exportId: string }

@Injectable()
export class AuditExportWorker {
  private readonly logger = new Logger(AuditExportWorker.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuditRepository,
    @Inject(REPORT_STORAGE) private readonly storage: ExportStorage,
    @Inject(getQueueToken(AUDIT_EXPORTS_QUEUE)) private readonly queue: Queue<AuditExportJob>,
  ) {}

  async process(job: AuditExportJob): Promise<void> {
    const started = await this.prisma.withTenant(job.tenantId, async (tx) => {
      if (!(await this.repo.transition(tx, job.exportId, 'RUNNING'))) return null;
      const record = await this.repo.findExport(tx, job.exportId);
      return record ? { id: record.id, cutoffAt: record.cutoffAt, filters: record.filters as AuditFilters } : null;
    });
    if (!started) return;
    try {
      if (!this.storage.available) throw new Error('StorageUnavailable');
      const rows = await this.prisma.withTenant(job.tenantId, (tx) => this.repo.exportRows(tx, started.filters, started.cutoffAt));
      if (rows.length > 250_000) throw new Error('ExportLimitExceeded');
      const data = buildAuditCsv(rows.map(auditView));
      const key = `audit-exports/${job.tenantId}/${started.id}.csv`;
      await this.storage.upload(key, data, 'text/csv; charset=utf-8');
      const completed = await this.prisma.withTenant(job.tenantId, (tx) => this.repo.transition(tx, started.id, 'READY', key));
      if (!completed) throw new Error('ExportStateChanged');
    } catch (error) {
      const errorClass = safeAuditExportError(error);
      await this.prisma.withTenant(job.tenantId, (tx) => this.repo.transition(tx, started.id, 'FAILED', undefined, errorClass)).catch(() => false);
      this.logger.warn({ tenantId: job.tenantId, exportId: started.id, errorClass }, 'Audit export failed');
    }
  }

  async recoverQueued(): Promise<number> {
    let queued = 0;
    for (const tenantId of await this.prisma.activeTenantIds()) {
      const rows = await this.prisma.withTenant(tenantId, (tx) => tx.auditExport.findMany({ where: { status: 'QUEUED' }, select: { id: true }, take: 100 }));
      for (const row of rows) {
        await this.queue.add('export', { tenantId, exportId: row.id }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { age: 86400000 } });
        queued += 1;
      }
    }
    return queued;
  }
}

@Processor(AUDIT_EXPORTS_QUEUE, { concurrency: 2 })
export class AuditExportProcessor extends WorkerHost {
  constructor(private readonly auditWorker: AuditExportWorker) { super(); }
  async process(job: Job<AuditExportJob>): Promise<void> {
    if (job.name === 'recovery') {
      await this.auditWorker.recoverQueued();
      return;
    }
    await this.auditWorker.process(job.data);
  }
}

@Injectable()
export class AuditExportScheduler implements OnApplicationBootstrap {
  constructor(@InjectQueue(AUDIT_EXPORTS_QUEUE) private readonly queue: Queue) {}
  onApplicationBootstrap(): void {
    void this.queue.upsertJobScheduler(AUDIT_EXPORTS_SCHEDULER, { every: AUDIT_EXPORT_SWEEP_MS }, { name: 'recovery', opts: { removeOnComplete: true, removeOnFail: 100 } }).catch(() => undefined);
  }
}

function safeAuditExportError(error: unknown): string {
  if (!(error instanceof Error)) return 'AuditExportError';
  if (error.message === 'StorageUnavailable') return 'StorageUnavailable';
  if (error.message === 'ExportLimitExceeded') return 'ExportLimitExceeded';
  if (error.message === 'ExportStateChanged') return 'ExportStateChanged';
  return 'AuditExportFailed';
}

export function buildAuditCsv(rows: readonly ReturnType<typeof auditView>[]): Buffer {
  const headers = ['id', 'createdAt', 'actorId', 'actorType', 'action', 'entityType', 'entityId', 'before', 'after', 'ip', 'userAgent', 'requestId'];
  const lines = [headers, ...rows.map((row) => [row.id, row.createdAt, row.actorId, row.actorType, row.action, row.entityType, row.entityId, row.before, row.after, row.ip, row.userAgent, row.requestId])];
  return Buffer.from(`${lines.map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`, 'utf8');
}

function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}
