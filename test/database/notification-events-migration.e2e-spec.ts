import { randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';
import { deployTo, scratchUrl } from './migration-scratch.js';

describe('notification event migration', () => {
  let owner: ReturnType<typeof ownerClient>;
  let database: string;
  let app: ReturnType<typeof createPrismaClient>;
  let scratchOwner: ReturnType<typeof createPrismaClient>;
  let tenantId: string;
  let userId: string;

  beforeAll(async () => {
    owner = ownerClient();
    database = `notification_migration_${randomUUID().replaceAll('-', '').slice(0, 8)}`;
    await owner.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    const dir = mkdtempSync(join(tmpdir(), 'notification-migration-'));
    const migrationPath = join(dir, 'migrations');
    const config = join(dir, 'prisma.config.ts');
    try {
      cpSync('prisma/migrations', migrationPath, { recursive: true });
      writeFileSync(config, `export default { schema: '${join(process.cwd(), 'prisma/schema.prisma').replaceAll('\\', '/')}', migrations: { path: '${migrationPath.replaceAll('\\', '/')}' }, datasource: { url: process.env.MIGRATION_DATABASE_URL } };`);
      deployTo(database, config);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    scratchOwner = createPrismaClient(scratchUrl(database));
    app = createPrismaClient(scratchUrl(database));
    const tenant = await createTenant(scratchOwner, { name: `Notification migration ${database}`, slug: `notification-mig-${database.slice(-8)}`, timezone: 'UTC', admin: { email: `admin-${database.slice(-8)}@example.test`, name: 'Migration admin' } });
    tenantId = tenant.id;
    userId = await runInTenant(scratchOwner, tenantId, async (tx) => (await tx.user.findFirstOrThrow()).id);
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.$disconnect();
      await scratchOwner?.$disconnect();
      await owner.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await owner.$disconnect();
    }
  });

  it('retains existing notification dedupe and persists tenant-scoped event keys', async () => {
    const row = await runInTenant(scratchOwner, tenantId, (tx) => tx.notification.create({ data: { tenantId, userId, type: 'task_assigned', channel: 'EMAIL', payload: {}, dedupeKey: `notification-migration:${userId}`, eventKey: 'same-event' } }));
    await runInTenant(scratchOwner, tenantId, (tx) => tx.notification.create({ data: { tenantId, userId, type: 'task_completed', channel: 'PUSH', payload: {}, dedupeKey: `notification-migration-duplicate:${userId}`, eventKey: 'same-event' } }));
    expect(await runInTenant(app, tenantId, (tx) => tx.notification.count({ where: { eventKey: 'same-event' } }))).toBe(2);
    expect(await runInTenant(app, tenantId, (tx) => tx.notification.count({ where: { id: row.id } }))).toBe(1);
  }, 30_000);
});
