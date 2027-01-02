import { Injectable } from '@nestjs/common';
import type { Prisma } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

export interface AuditFilters {
  from?: string;
  to?: string;
  actorId?: string;
  actorType?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
}

export interface AuditCursor {
  createdAt: Date;
  id: bigint;
}

const AUDIT_SELECT = {
  id: true,
  actorId: true,
  actorType: true,
  action: true,
  entityType: true,
  entityId: true,
  before: true,
  after: true,
  ip: true,
  userAgent: true,
  requestId: true,
  createdAt: true,
} satisfies Prisma.AuditLogSelect;

export type AuditRecord = Prisma.AuditLogGetPayload<{ select: typeof AUDIT_SELECT }>;

@Injectable()
export class AuditRepository {
  async taskPeople(tx: TenantTransaction, records: AuditRecord[]) {
    const ids = new Set<string>();
    for (const row of records) {
      if (row.entityType !== 'Task') continue;
      if (row.actorType === 'USER' && row.actorId) ids.add(row.actorId);
      for (const snapshot of [row.before, row.after]) {
        if (snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) && typeof snapshot.assigneeId === 'string') {
          ids.add(snapshot.assigneeId);
        }
      }
    }
    const users = ids.size ? await tx.user.findMany({ where: { id: { in: [...ids] } }, select: { id: true, name: true } }) : [];
    return Object.fromEntries(users.map(user => [user.id, user.name]));
  }

  list(tx: TenantTransaction, filters: AuditFilters, limit: number, after: AuditCursor | null): Promise<AuditRecord[]> {
    return tx.auditLog.findMany({
      where: { ...auditWhere(filters), ...(after ? { OR: [
        { createdAt: { lt: after.createdAt } },
        { createdAt: after.createdAt, id: { lt: after.id } },
      ] } : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      select: AUDIT_SELECT,
    });
  }

  createExport(tx: TenantTransaction, data: { id: string; tenantId: string; userId: string; filters: Prisma.InputJsonObject; cutoffAt: Date }) {
    return tx.auditExport.create({ data: { ...data, status: 'QUEUED' }, select: { id: true, status: true } });
  }

  findExport(tx: TenantTransaction, id: string) {
    return tx.auditExport.findUnique({ where: { id } });
  }

  listExports(tx: TenantTransaction, userId: string) {
    return tx.auditExport.findMany({
      where: { userId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
      select: { id: true, status: true, createdAt: true },
    });
  }

  exportRows(tx: TenantTransaction, filters: AuditFilters, cutoffAt: Date): Promise<AuditRecord[]> {
    const baseWhere = auditWhere(filters);
    const baseCreatedAt = baseWhere.createdAt as Prisma.DateTimeFilter<'AuditLog'> | undefined;
    const createdAt: Prisma.DateTimeFilter<'AuditLog'> = baseCreatedAt ? { ...baseCreatedAt, lte: cutoffAt } : { lte: cutoffAt };
    return tx.auditLog.findMany({
      where: { ...baseWhere, createdAt },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 250_001,
      select: AUDIT_SELECT,
    });
  }

  async transition(tx: TenantTransaction, id: string, status: 'RUNNING' | 'READY' | 'FAILED', objectKey?: string, error?: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT public.audit_export_transition(${id}::uuid, ${status}::"AuditExportStatus", ${objectKey ?? null}, ${error ?? null}) AS n`;
    return (row?.n ?? 0) === 1;
  }
}

function auditWhere(filters: AuditFilters): Prisma.AuditLogWhereInput {
  const createdAt: Prisma.DateTimeFilter<'AuditLog'> = {};
  if (filters.from) createdAt.gte = new Date(`${filters.from}T00:00:00.000Z`);
  if (filters.to) createdAt.lte = new Date(`${filters.to}T23:59:59.999Z`);
  return {
    ...(Object.keys(createdAt).length ? { createdAt } : {}),
    ...(filters.actorId ? { actorId: filters.actorId } : {}),
    ...(filters.actorType ? { actorType: filters.actorType as Prisma.EnumActorTypeFilter<'AuditLog'> } : {}),
    ...(filters.action ? { action: filters.action } : {}),
    ...(filters.entityType ? { entityType: filters.entityType } : {}),
    ...(filters.entityId ? { entityId: filters.entityId } : {}),
  };
}
