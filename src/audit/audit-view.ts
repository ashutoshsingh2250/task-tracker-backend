import type { AuditRecord } from './audit-read.repository.js';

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
