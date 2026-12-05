import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { type AuditEntry, writeAudit, writeAudits } from '../audit/audit.repository.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

export interface AttendanceAuditEntry {
  action: string;
  entityType: 'Tenant' | 'Site' | 'Geofence' | 'Shift' | 'ShiftAssignment' | 'Holiday' | 'Punch' | 'RegularizationRequest' | 'PunchReview' | 'User';
  entityId: string;
  before?: Prisma.InputJsonObject;
  after?: Prisma.InputJsonObject;
}

function toAuditEntry(ctx: AuthContext, meta: RequestMeta, entry: AttendanceAuditEntry): AuditEntry {
  return { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, meta, ...entry };
}

export function auditAttendanceChange(tx: TenantTransaction, ctx: AuthContext, meta: RequestMeta, entry: AttendanceAuditEntry) {
  return writeAudit(tx, toAuditEntry(ctx, meta, entry));
}

export function auditAttendanceChanges(
  tx: TenantTransaction,
  ctx: AuthContext,
  meta: RequestMeta,
  entries: readonly AttendanceAuditEntry[],
) {
  return writeAudits(
    tx,
    entries.map((entry) => toAuditEntry(ctx, meta, entry)),
  );
}

/** Copies a JSON-safe view for an audit snapshot, without timestamps. */
export function auditSnapshot(view: object): Prisma.InputJsonObject {
  return JSON.parse(
    JSON.stringify(view, (key, value: unknown) => (key === 'createdAt' || key === 'updatedAt' ? undefined : value)),
  ) as Prisma.InputJsonObject;
}
