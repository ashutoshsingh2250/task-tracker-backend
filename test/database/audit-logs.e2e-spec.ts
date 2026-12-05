import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient, seedTenantWithPunch } from './helpers.js';

const PERMISSION_DENIED = /permission denied for table audit_logs/;

describe('audit_logs is append-only for app_user', () => {
  let owner: PrismaClient;
  let app: PrismaClient;
  let tenantId: string;

  beforeAll(async () => {
    owner = ownerClient();
    app = appClient();
    ({ tenant: { id: tenantId } } = await seedTenantWithPunch(owner));
    await runInTenant(app, tenantId, (tx) =>
      tx.auditLog.create({
        data: { tenantId, actorType: 'SYSTEM', action: 'test.created', entityType: 'Test', entityId: 'probe' },
      }),
    );
  });

  afterAll(async () => {
    await Promise.all([owner.$disconnect(), app.$disconnect()]);
  });

  it('can insert and read entries', async () => {
    const rows = await runInTenant(app, tenantId, (tx) => tx.auditLog.findMany({ where: { entityId: 'probe' } }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action: 'test.created', entityId: 'probe' });
  });

  it('rejects UPDATE', async () => {
    await expect(
      runInTenant(app, tenantId, (tx) => tx.$executeRaw`UPDATE "audit_logs" SET "action" = 'test.tampered'`),
    ).rejects.toThrow(PERMISSION_DENIED);
    await expect(
      runInTenant(app, tenantId, (tx) => tx.auditLog.updateMany({ data: { action: 'test.tampered' } })),
    ).rejects.toThrow(PERMISSION_DENIED);
  });

  it('rejects DELETE and TRUNCATE', async () => {
    await expect(runInTenant(app, tenantId, (tx) => tx.$executeRaw`DELETE FROM "audit_logs"`)).rejects.toThrow(
      PERMISSION_DENIED,
    );
    await expect(runInTenant(app, tenantId, (tx) => tx.auditLog.deleteMany())).rejects.toThrow(PERMISSION_DENIED);
    await expect(runInTenant(app, tenantId, (tx) => tx.$executeRaw`TRUNCATE "audit_logs"`)).rejects.toThrow(
      PERMISSION_DENIED,
    );
  });

  it('leaves the entry unchanged after the rejected attempts', async () => {
    const rows = await runInTenant(owner, tenantId, (tx) => tx.auditLog.findMany({ orderBy: { id: 'asc' } }));
    expect(rows.map((r) => r.action)).toEqual(['tenant.created', ...Array<string>(5).fill('role.created'), 'task_status.seeded', 'test.created']);
  });
});
