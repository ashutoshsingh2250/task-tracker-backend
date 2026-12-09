import { Injectable, Inject } from '@nestjs/common';
import { getQueueToken } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { writeAudit } from './audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RequestValidationError } from '../common/problems.js';
import { NotFoundError, OutOfScopeError, PermissionDeniedError } from '../rbac/rbac.errors.js';
import type { Access } from '../rbac/access.js';
import { Clock } from '../common/clock.js';
import { ExportStorageUnavailableError } from '../reports/reports.errors.js';
import { AUDIT_EXPORTS_QUEUE, type AuditExportJob } from './audit-export.processor.js';
import { AuditRepository, type AuditFilters, type AuditRecord } from './audit-read.repository.js';
import { REPORT_STORAGE, type ExportStorage } from '../reports/export-storage.js';

const MAX_WINDOW_MS = 366 * 24 * 60 * 60 * 1000;

@Injectable()
export class AuditService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuditRepository,
    private readonly clock: Clock,
    @Inject(REPORT_STORAGE) private readonly storage: ExportStorage,
    @Inject(getQueueToken(AUDIT_EXPORTS_QUEUE)) private readonly queue: Queue<AuditExportJob>,
  ) {}

  async list(ctx: AuthContext, access: Access, filters: AuditFilters, limitInput?: string, cursorInput?: string) {
    this.assertTenantAuditAccess(ctx, access);
    validateFilters(filters);
    const limit = limitInput ? Number(limitInput) : 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw validation('limit', 'Use a whole number from 1 to 100.');
    const after = cursorInput ? decodeAuditCursor(cursorInput) : null;
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await this.repo.list(tx, filters, limit + 1, after);
      const hasMore = rows.length > limit;
      const page = hasMore ? rows.slice(0, limit) : rows;
      const last = page.at(-1);
      return {
        items: page.map(auditView),
        nextCursor: hasMore && last ? encodeAuditCursor(last) : null,
      };
    });
  }

  async requestExport(ctx: AuthContext, access: Access, filters: AuditFilters, meta: RequestMeta) {
    this.assertTenantAuditAccess(ctx, access);
    validateFilters(filters);
    if (!this.storage.available) throw new ExportStorageUnavailableError();
    const cutoffAt = this.clock.now();
    const normalized = cleanFilters(filters);
    const id = randomUUID();
    const result = await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const row = await this.repo.createExport(tx, { id, tenantId: ctx.tenantId, userId: ctx.userId, filters: normalized, cutoffAt });
      await writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action: 'audit.export_requested', entityType: 'AuditExport', entityId: row.id, after: { format: 'CSV', filters: normalized, cutoffAt: cutoffAt.toISOString() }, meta });
      return row;
    });
    await this.queue.add('export', { tenantId: ctx.tenantId, exportId: result.id }, { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { age: 86400000 } }).catch(() => undefined);
    return { id: result.id, status: 'QUEUED' as const };
  }

  async listExports(ctx: AuthContext, access: Access) {
    this.assertTenantAuditAccess(ctx, access);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => (await this.repo.listExports(tx, ctx.userId)).map((row) => ({ id: row.id, status: row.status, createdAt: row.createdAt.toISOString() })));
  }

  async exportStatus(ctx: AuthContext, access: Access, id: string) {
    this.assertTenantAuditAccess(ctx, access);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const row = await this.repo.findExport(tx, id);
      if (!row || row.userId !== ctx.userId) throw new NotFoundError('Audit export');
      const url = row.status === 'READY' && row.objectKey && this.storage.available ? await this.storage.presignView(row.objectKey, 'text/csv; charset=utf-8') : null;
      return { id: row.id, status: row.status, url, error: row.status === 'FAILED' ? row.error : null };
    });
  }

  private assertTenantAuditAccess(ctx: AuthContext, access: Access): void {
    if (!access.has('audit:read')) throw new PermissionDeniedError();
    if (!access.grantsFor('audit:read').some((grant) => grant.scope === 'TENANT')) throw new OutOfScopeError('Audit records require tenant-wide audit:read access.');
  }
}

export function auditView(row: AuditRecord) {
  return {
    id: row.id.toString(),
    actorId: row.actorId,
    actorType: row.actorType,
    action: row.action,
    entityType: row.entityType,
    entityId: row.entityId,
    before: row.before,
    after: row.after,
    ip: row.ip,
    userAgent: row.userAgent,
    requestId: row.requestId,
    createdAt: row.createdAt.toISOString(),
  };
}

export function validateFilters(filters: AuditFilters): void {
  if (filters.from && filters.to) {
    const from = Date.parse(`${filters.from}T00:00:00.000Z`);
    const to = Date.parse(`${filters.to}T23:59:59.999Z`);
    if (to < from) throw validation('to', 'Must be on or after from.');
    if (to - from > MAX_WINDOW_MS) throw validation('to', 'The filter window cannot exceed 366 days.');
  }
}

export function cleanFilters(filters: AuditFilters): Record<string, string> {
  return Object.fromEntries(Object.entries(filters).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function encodeAuditCursor(row: { createdAt: Date; id: bigint }): string {
  return Buffer.from(JSON.stringify([row.createdAt.toISOString(), row.id.toString()])).toString('base64url');
}

export function decodeAuditCursor(cursor: string): { createdAt: Date; id: bigint } {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string' && /^\d+$/.test(value[1])) {
      const createdAt = new Date(value[0]);
      const id = BigInt(value[1]);
      if (!Number.isNaN(createdAt.getTime())) return { createdAt, id };
    }
  } catch { /* invalid cursor */ }
  throw validation('cursor', 'Use the nextCursor from the previous page.');
}

function validation(field: string, message: string) {
  return new RequestValidationError([{ field, messages: [message] }]);
}
