import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';
import { deployTo, scratchUrl } from './migration-scratch.js';

describe('task recurrence migration', () => {
  let owner: ReturnType<typeof ownerClient>;
  let database: string;
  let app: ReturnType<typeof createPrismaClient>;
  let scratchOwner: ReturnType<typeof createPrismaClient>;
  let tenantId: string;
  let sourceTaskId: string;

  beforeAll(async () => {
    owner = ownerClient();
    database = `task_migration_${Math.random().toString(16).slice(2, 10)}`;
    await owner.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    const dir = mkdtempSync(join(tmpdir(), 'task-migration-'));
    try {
      cpSync('prisma/migrations', join(dir, 'migrations'), { recursive: true });
      const config = join(dir, 'prisma.config.ts');
      const fs = await import('node:fs');
      fs.writeFileSync(config, `export default { schema: '${join(process.cwd(), 'prisma/schema.prisma').replaceAll('\\', '/')}', migrations: { path: '${join(dir, 'migrations').replaceAll('\\', '/')}' }, datasource: { url: process.env.MIGRATION_DATABASE_URL } };`);
      const originalPath = process.env.MIGRATION_DATABASE_URL;
      process.env.MIGRATION_DATABASE_URL = scratchUrl(database);
      try {
        deployTo(database, config);
      } finally {
        if (originalPath === undefined) delete process.env.MIGRATION_DATABASE_URL;
        else process.env.MIGRATION_DATABASE_URL = originalPath;
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    scratchOwner = createPrismaClient(scratchUrl(database));
    app = createPrismaClient(scratchUrl(database));
    const tenant = await createTenant(scratchOwner, { name: `Recurrence migration ${database}`, slug: `task-mig-${database.slice(-8)}`, timezone: 'UTC', admin: { email: `admin-${database.slice(-8)}@example.test`, name: 'Migration admin' } });
    tenantId = tenant.id;
    sourceTaskId = await runInTenant(scratchOwner, tenantId, async (tx) => {
      const status = await tx.taskStatus.findFirstOrThrow({ where: { category: 'TODO' } });
      const creator = await tx.user.findFirstOrThrow();
      const task = await tx.task.create({ data: { tenantId, title: 'Master', statusId: status.id, priority: 'MEDIUM', creatorId: creator.id, sortOrder: 1 } });
      await tx.task.create({ data: { tenantId, title: 'Occurrence', statusId: status.id, priority: 'MEDIUM', creatorId: creator.id, recurrenceSourceId: task.id, recurrenceDate: new Date('2026-12-08T00:00:00Z'), sortOrder: 2 } });
      await tx.notification.create({ data: { tenantId, userId: creator.id, type: 'task_overdue', channel: 'EMAIL', payload: {}, dedupeKey: `task:${task.id}:2026-12-08:email` } });
      return task.id;
    });
  }, 60_000);

  afterAll(async () => {
    try {
      await app?.$disconnect();
      await scratchOwner?.$disconnect();
      await owner.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await owner.$disconnect();
    }
  }, 60_000);

  it('enforces unique occurrence and reminder keys and tenant-matched series references', async () => {
    await expect(runInTenant(scratchOwner, tenantId, async (tx) => {
      const status = await tx.taskStatus.findFirstOrThrow({ where: { category: 'TODO' } });
      const creator = await tx.user.findFirstOrThrow();
      await tx.task.create({ data: { tenantId, title: 'Duplicate occurrence', statusId: status.id, priority: 'MEDIUM', creatorId: creator.id, recurrenceSourceId: sourceTaskId, recurrenceDate: new Date('2026-12-08T00:00:00Z'), sortOrder: 3 } });
    })).rejects.toThrow(/tasks_unique_recurrence_occurrence|Unique constraint/);
    await expect(runInTenant(scratchOwner, tenantId, async (tx) => {
      const user = await tx.user.findFirstOrThrow();
      await tx.notification.create({ data: { tenantId, userId: user.id, type: 'task_overdue', channel: 'EMAIL', payload: {}, dedupeKey: `task:${sourceTaskId}:2026-12-08:email` } });
    })).rejects.toThrow(/notifications_unique_dedupe_key|Unique constraint/);

    const otherSlug = `other-${database.slice(-8)}`;
    const other = await createTenant(scratchOwner, { name: `Other recurrence ${database}`, slug: otherSlug, timezone: 'UTC', admin: { email: `other-${database.slice(-8)}@example.test`, name: 'Other admin' } });
    const otherTask = await runInTenant(scratchOwner, other.id, async (tx) => {
      const status = await tx.taskStatus.findFirstOrThrow({ where: { category: 'TODO' } });
      const creator = await tx.user.findFirstOrThrow();
      return tx.task.create({ data: { tenantId: other.id, title: 'Other master', statusId: status.id, priority: 'MEDIUM', creatorId: creator.id, sortOrder: 1 } });
    });
    await expect(runInTenant(scratchOwner, tenantId, async (tx) => {
      const status = await tx.taskStatus.findFirstOrThrow({ where: { category: 'TODO' } });
      const creator = await tx.user.findFirstOrThrow();
      await tx.task.create({ data: { tenantId, title: 'Cross tenant occurrence', statusId: status.id, priority: 'MEDIUM', creatorId: creator.id, recurrenceSourceId: otherTask.id, recurrenceDate: new Date('2026-12-09T00:00:00Z'), sortOrder: 3 } });
    })).rejects.toThrow();
  }, 30_000);
});
