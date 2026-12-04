import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { writeAudit } from '../audit/audit.repository.js';
import { RequestValidationError } from '../common/problems.js';
import type { Prisma } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

/** Levels of department nesting, counting a top-level department as 1. */
export const MAX_DEPARTMENT_DEPTH = 5;

export function invalidField(field: string, message: string): RequestValidationError {
  return new RequestValidationError([{ field, messages: [message] }]);
}

export function cleanName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    throw invalidField('name', 'Enter a name.');
  }
  return trimmed;
}

/** PATCH needs at least one of the listed fields. */
export function requireSomeField(input: object, fields: readonly string[]): void {
  if (fields.every((field) => (input as Record<string, unknown>)[field] === undefined)) {
    throw invalidField(fields[0], `Send at least one of: ${fields.join(', ')}.`);
  }
}

/** Audit snapshot of a unit: its fields without timestamps. */
export function snapshot(record: object): Prisma.InputJsonObject {
  return Object.fromEntries<Prisma.InputJsonValue>(
    Object.entries(record as Record<string, Prisma.InputJsonValue>).filter(([key]) => key !== 'createdAt' && key !== 'updatedAt'),
  );
}

export interface OrgAuditEntry {
  action: string;
  entityType: 'LegalEntity' | 'Site' | 'Department' | 'Team';
  entityId: string;
  before?: Prisma.InputJsonObject;
  after?: Prisma.InputJsonObject;
}

export function auditOrgChange(tx: TenantTransaction, ctx: AuthContext, meta: RequestMeta, entry: OrgAuditEntry): Promise<void> {
  return writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, meta, ...entry });
}
