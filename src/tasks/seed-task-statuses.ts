import { writeAudit } from '../audit/audit.repository.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { DEFAULT_STATUSES } from './task-rules.js';

/**
 * Gives a tenant the default task statuses (To do, In progress, In review, Done) if it has none at all, live
 * or deactivated, with one audit entry. Run by tenant:create and by roles:sync for existing tenants.
 * Idempotent. Returns how many statuses were created.
 */
export async function seedTaskStatuses(tx: TenantTransaction, tenantId: string, source: 'tenant:create' | 'roles:sync'): Promise<number> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`task-statuses:${tenantId}`}, 0))`;
  if ((await tx.taskStatus.count()) > 0) {
    return 0;
  }
  await tx.taskStatus.createMany({ data: DEFAULT_STATUSES.map((status, position) => ({ tenantId, name: status.name, category: status.category, sortOrder: position })) });
  const created = await tx.taskStatus.findMany({ orderBy: { sortOrder: 'asc' }, select: { id: true, category: true, sortOrder: true } });
  await writeAudit(tx, {
    tenantId,
    actorType: 'SYSTEM',
    action: 'task_status.seeded',
    entityType: 'TaskStatus',
    entityId: null,
    after: { statuses: created.map((status) => ({ id: status.id, category: status.category, position: status.sortOrder })), source },
  });
  return created.length;
}
