import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';
import { deployTo, scratchUrl } from './migration-scratch.js';

describe('audit export migration', () => {
  let owner: ReturnType<typeof ownerClient>;
  let database: string;
  let app: ReturnType<typeof createPrismaClient>;
  let scratchOwner: ReturnType<typeof createPrismaClient>;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    owner = ownerClient();
    database = `audit_export_migration_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    await owner.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    deployTo(database);
    scratchOwner = createPrismaClient(scratchUrl(database));
    app = createPrismaClient(injectAppUrl(database));
    const tenant = await createTenant(scratchOwner, { name: `Audit export ${database}`, slug: `audit-export-${database.slice(-8)}`, timezone: 'UTC', admin: { email: `admin-${database.slice(-8)}@example.test`, name: 'Migration admin' } });
    tenantId = tenant.id;
    userId = await runInTenant(scratchOwner, tenantId, async (tx) => (await tx.user.findFirstOrThrow()).id);
  }, 120_000);

  afterAll(async () => {
    try {
      await app?.$disconnect();
      await scratchOwner?.$disconnect();
      await owner.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await owner.$disconnect();
    }
  });

  it('enforces tenant RLS and app role cannot update or delete export rows', async () => {
    const created = await runInTenant(app, tenantId, (tx) => tx.auditExport.create({ data: { tenantId, userId, cutoffAt: new Date() } }));
    expect(await runInTenant(app, tenantId, (tx) => tx.auditExport.count({ where: { id: created.id } }))).toBe(1);
    await expect(runInTenant(app, tenantId, (tx) => tx.auditExport.update({ where: { id: created.id }, data: { status: 'RUNNING' } }))).rejects.toThrow();
    await expect(runInTenant(app, tenantId, (tx) => tx.auditExport.delete({ where: { id: created.id } }))).rejects.toThrow();
    const other = await createTenant(scratchOwner, { name: `Other ${database}`, slug: `audit-other-${database.slice(-8)}`, timezone: 'UTC', admin: { email: `other-${database.slice(-8)}@example.test`, name: 'Other admin' } });
    expect(await runInTenant(app, other.id, (tx) => tx.auditExport.count({ where: { id: created.id } }))).toBe(0);
  }, 30_000);

  it('allows only constrained forward lifecycle transitions through the function', async () => {
    const created = await runInTenant(app, tenantId, (tx) => tx.auditExport.create({ data: { tenantId, userId, cutoffAt: new Date() } }));
    const running = await runInTenant(app, tenantId, (tx) => tx.$queryRaw<{ audit_export_transition: number }[]>`SELECT public.audit_export_transition(${created.id}::uuid, 'RUNNING'::"AuditExportStatus", NULL, NULL)`);
    expect(running[0].audit_export_transition).toBe(1);
    expect(await runInTenant(app, tenantId, (tx) => tx.auditExport.findUniqueOrThrow({ where: { id: created.id } })).then((row) => row.status)).toBe('RUNNING');
    const ready = await runInTenant(app, tenantId, (tx) => tx.$queryRaw<{ audit_export_transition: number }[]>`SELECT public.audit_export_transition(${created.id}::uuid, 'READY'::"AuditExportStatus", ${'audit-exports/test.csv'}, NULL)`);
    expect(ready[0].audit_export_transition).toBe(1);
    expect(await runInTenant(app, tenantId, (tx) => tx.auditExport.findUniqueOrThrow({ where: { id: created.id } })).then((row) => row.status)).toBe('READY');
    const unchanged = await runInTenant(app, tenantId, (tx) => tx.$queryRaw<{ audit_export_transition: number }[]>`SELECT public.audit_export_transition(${created.id}::uuid, 'FAILED'::"AuditExportStatus", NULL, ${'Error'})`);
    expect(unchanged[0].audit_export_transition).toBe(0);
    expect(await runInTenant(app, tenantId, (tx) => tx.auditExport.findUniqueOrThrow({ where: { id: created.id } })).then((row) => row.status)).toBe('READY');
  }, 30_000);
});

function injectAppUrl(database: string): string {
  const url = new URL(inject('databaseUrls').app);
  url.pathname = `/${database}`;
  return url.toString();
}
