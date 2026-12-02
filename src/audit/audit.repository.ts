import type { ActorType, Prisma } from '../generated/prisma/client.js';
import type { RequestMeta } from '../auth/auth-context.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

export interface AuditEntry {
  tenantId: string;
  actorType: ActorType;
  actorId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  meta?: RequestMeta;
}

/** Call inside the transaction that makes the change. Never pass secrets, codes, or hashes in before or after. */
export async function writeAudit(tx: TenantTransaction, entry: AuditEntry): Promise<void> {
  await tx.auditLog.create({
    data: {
      tenantId: entry.tenantId,
      actorType: entry.actorType,
      actorId: entry.actorId ?? null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId ?? null,
      before: entry.before,
      after: entry.after,
      ip: entry.meta?.ip,
      userAgent: entry.meta?.userAgent,
      requestId: entry.meta?.requestId,
    },
  });
}
