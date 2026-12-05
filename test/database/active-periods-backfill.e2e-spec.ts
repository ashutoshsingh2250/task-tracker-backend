import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient, UserStatus } from '../../src/generated/prisma/client.js';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';

const MIGRATION_NAME = '20261205230000_attendance_day_finalization';
const MIGRATION = `prisma/migrations/${MIGRATION_NAME}/migration.sql`;
const PROTECTED_TABLES = "relname IN ('users', 'audit_logs', 'user_active_periods') AND relkind = 'r'";

/** The text between `-- BEGIN <name>` and `-- END <name>` in the migration. */
function section(name: string): string {
  const sql = readFileSync(MIGRATION, 'utf8');
  const start = sql.indexOf(`-- BEGIN ${name}`);
  const end = sql.indexOf(`-- END ${name}`);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return sql.slice(start, end);
}

/** The backfill section, as separate statements (Prisma runs one statement per call). */
function backfillStatements(): string[] {
  return section('user_active_periods backfill')
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** The row security check, one DO statement. */
const rowSecurityCheck = () => section('row security check').trim();

const at = (date: string) => new Date(`${date}T10:00:00Z`);

function scratchUrl(database: string): string {
  const url = new URL(inject('databaseUrls').owner);
  url.pathname = `/${database}`;
  return url.toString();
}

/** `prisma migrate deploy` into the database, optionally with another Prisma config file. */
function deploy(database: string, config?: string): void {
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', ...(config ? ['--config', config] : [])], {
    env: { ...process.env, MIGRATION_DATABASE_URL: scratchUrl(database) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * The user_active_periods backfill and row security check in migration attendance_day_finalization, in
 * scratch databases. The shared test database cannot be used: the backfill takes table locks and would add
 * periods for other files' users.
 */
describe('Active period backfill (migration attendance_day_finalization)', () => {
  const database = `tasktracker_backfill_${randomBytes(6).toString('hex')}`;
  let admin: PrismaClient;
  let scratch: PrismaClient;

  beforeAll(async () => {
    admin = ownerClient();
    await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    deploy(database);
    scratch = createPrismaClient(scratchUrl(database), { poolSize: 1 });
  }, 120_000);

  afterAll(async () => {
    try {
      await scratch?.$disconnect();
    } finally {
      try {
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      } finally {
        await admin.$disconnect();
      }
    }
  });

  const runBackfill = () =>
    scratch.$transaction(async (tx) => {
      for (const statement of backfillStatements()) {
        await tx.$executeRawUnsafe(statement);
      }
      await tx.$executeRawUnsafe(rowSecurityCheck());
    });

  const forcedTables = (client: PrismaClient) =>
    client.$queryRawUnsafe<{ table: string; enabled: boolean; forced: boolean }[]>(
      `SELECT relname AS "table", relrowsecurity AS "enabled", relforcerowsecurity AS "forced" FROM pg_class WHERE ${PROTECTED_TABLES} ORDER BY relname`,
    );

  it('fails the row security check, and rolls back, when FORCE is off on any of the three tables', async () => {
    for (const table of ['users', 'audit_logs', 'user_active_periods']) {
      await expect(
        scratch.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`ALTER TABLE "${table}" NO FORCE ROW LEVEL SECURITY`);
          await tx.$executeRawUnsafe(rowSecurityCheck());
        }),
      ).rejects.toThrow(/must have row level security enabled and forced/);
    }
    await scratch.$transaction((tx) => tx.$executeRawUnsafe(rowSecurityCheck()));
    expect((await forcedTables(scratch)).every((row) => row.enabled && row.forced)).toBe(true);
  });

  it('rolls back the whole migration, FORCE included, when a statement fails in the middle of the backfill', async () => {
    const failing = `tasktracker_atomic_${randomBytes(6).toString('hex')}`;
    const dir = mkdtempSync(join(tmpdir(), 'migration-atomic-'));
    let client: PrismaClient | undefined;
    await admin.$executeRawUnsafe(`CREATE DATABASE "${failing}"`);
    try {
      cpSync('prisma/migrations', join(dir, 'migrations'), { recursive: true });
      const copy = join(dir, 'migrations', MIGRATION_NAME, 'migration.sql');
      const lifted = 'ALTER TABLE "user_active_periods" NO FORCE ROW LEVEL SECURITY;';
      const sql = readFileSync(copy, 'utf8');
      expect(sql).toContain(lifted);
      writeFileSync(copy, sql.replace(lifted, `${lifted}\nSELECT 1 / 0;`));
      const slash = (path: string) => path.replaceAll('\\', '/');
      const config = join(dir, 'prisma.config.mjs');
      writeFileSync(
        config,
        `export default { schema: '${slash(resolve('prisma/schema.prisma'))}', migrations: { path: '${slash(join(dir, 'migrations'))}' }, datasource: { url: process.env.MIGRATION_DATABASE_URL } };\n`,
      );

      let failure: unknown;
      try {
        deploy(failing, config);
      } catch (error) {
        failure = error;
      }
      const { stdout = '', stderr = '' } = (failure ?? {}) as { stdout?: Buffer; stderr?: Buffer };
      expect(`${stdout.toString()}${stderr.toString()}`).toMatch(/division by zero/);

      client = createPrismaClient(scratchUrl(failing), { poolSize: 1 });
      expect(await forcedTables(client)).toEqual([
        { table: 'audit_logs', enabled: true, forced: true },
        { table: 'users', enabled: true, forced: true },
      ]);
      const [state] = await client.$queryRaw<{ periods: string | null; recompute: string | null; finished: boolean }[]>`
        SELECT to_regclass('user_active_periods')::text AS "periods", to_regclass('attendance_recompute_requests')::text AS "recompute",
               (SELECT finished_at IS NOT NULL FROM _prisma_migrations WHERE migration_name = ${MIGRATION_NAME}) AS "finished"`;
      expect(state).toEqual({ periods: null, recompute: null, finished: false });
    } finally {
      try {
        await client?.$disconnect();
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${failing}" WITH (FORCE)`);
      }
    }
  }, 120_000);

  it('derives periods from the audit trail, falls back to user times, is idempotent, and restores FORCE', async () => {
    const tag = randomUUID().slice(0, 8);
    const tenant = await createTenant(scratch, { name: `Backfill ${tag}`, slug: `backfill-${tag}`, timezone: 'Asia/Kolkata' });
    const other = await createTenant(scratch, { name: `Backfill other ${tag}`, slug: `backfill-other-${tag}`, timezone: 'Asia/Kolkata' });

    type Event = [action: 'auth.password_reset' | 'user.reactivated' | 'user.deactivated', date: string, status?: UserStatus];
    const seed = (tenantId: string, label: string, status: UserStatus, hasPassword: boolean, updated: string, events: Event[]) =>
      runInTenant(scratch, tenantId, async (tx) => {
        const user = await tx.user.create({
          data: {
            tenantId,
            email: `${label}-${tag}@example.test`,
            name: `Backfill ${label}`,
            status,
            passwordHash: hasPassword ? 'fictional-hash' : null,
            createdAt: at('2026-01-01'),
            updatedAt: at(updated),
          },
        });
        for (const [action, date, after] of events) {
          await tx.auditLog.create({
            data: {
              tenantId,
              actorType: action === 'auth.password_reset' ? 'USER' : 'SYSTEM',
              action,
              entityType: 'User',
              entityId: user.id,
              after: { status: after ?? (action === 'user.deactivated' ? 'DEACTIVATED' : 'ACTIVE') },
              createdAt: at(date),
            },
          });
        }
        return user.id;
      });

    const ids = {
      // Deactivated, reactivated, and deactivated again: two closed periods.
      flip: await seed(tenant.id, 'flip', 'DEACTIVATED', true, '2026-04-01', [
        ['auth.password_reset', '2026-01-02'],
        ['user.deactivated', '2026-02-01'],
        ['user.reactivated', '2026-03-01'],
        ['user.deactivated', '2026-04-01'],
      ]),
      back: await seed(tenant.id, 'back', 'ACTIVE', true, '2026-03-01', [
        ['auth.password_reset', '2026-01-02'],
        ['user.deactivated', '2026-02-01'],
        ['user.reactivated', '2026-03-01'],
      ]),
      plain: await seed(tenant.id, 'plain', 'ACTIVE', true, '2026-01-01', []),
      invited: await seed(tenant.id, 'invited', 'INVITED', false, '2026-01-01', []),
      neverActive: await seed(tenant.id, 'never', 'DEACTIVATED', false, '2026-02-01', [['user.deactivated', '2026-02-01']]),
      reinvited: await seed(tenant.id, 'reinvited', 'INVITED', false, '2026-03-01', [
        ['user.deactivated', '2026-02-01'],
        ['user.reactivated', '2026-03-01', 'INVITED'],
      ]),
      noAudit: await seed(tenant.id, 'noaudit', 'DEACTIVATED', true, '2026-03-01', []),
      // Activated before the audit trail: the first period is unknown, so only the later one is kept.
      early: await seed(tenant.id, 'early', 'ACTIVE', true, '2026-03-01', [
        ['user.deactivated', '2026-02-01'],
        ['user.reactivated', '2026-03-01'],
      ]),
      unclosed: await seed(tenant.id, 'unclosed', 'DEACTIVATED', true, '2026-02-15', [['auth.password_reset', '2026-01-02']]),
      elsewhere: await seed(other.id, 'elsewhere', 'ACTIVE', true, '2026-01-01', []),
    };

    await runBackfill();

    const periodsIn = (tenantId: string) =>
      runInTenant(scratch, tenantId, (tx) =>
        tx.userActivePeriod.findMany({ select: { tenantId: true, userId: true, startedAt: true, endedAt: true }, orderBy: [{ userId: 'asc' }, { startedAt: 'asc' }] }),
      );
    const byUser = (rows: Awaited<ReturnType<typeof periodsIn>>) => {
      const grouped: Record<string, [string, string | null][]> = {};
      for (const row of rows) {
        const label = Object.entries(ids).find(([, id]) => id === row.userId)![0];
        (grouped[label] ??= []).push([row.startedAt.toISOString().slice(0, 10), row.endedAt?.toISOString().slice(0, 10) ?? null]);
      }
      return grouped;
    };

    const mine = await periodsIn(tenant.id);
    expect(mine.every((row) => row.tenantId === tenant.id)).toBe(true);
    expect(byUser(mine)).toEqual({
      flip: [
        ['2026-01-02', '2026-02-01'],
        ['2026-03-01', '2026-04-01'],
      ],
      back: [
        ['2026-01-02', '2026-02-01'],
        ['2026-03-01', null],
      ],
      plain: [['2026-01-01', null]],
      noAudit: [['2026-01-01', '2026-03-01']],
      early: [['2026-03-01', null]],
      unclosed: [['2026-01-02', '2026-02-15']],
    });
    const theirs = await periodsIn(other.id);
    expect(theirs).toEqual([{ tenantId: other.id, userId: ids.elsewhere, startedAt: at('2026-01-01'), endedAt: null }]);

    await runBackfill();
    expect(await periodsIn(tenant.id)).toEqual(mine);
    expect(await periodsIn(other.id)).toEqual(theirs);

    expect(await forcedTables(scratch)).toEqual([
      { table: 'audit_logs', enabled: true, forced: true },
      { table: 'user_active_periods', enabled: true, forced: true },
      { table: 'users', enabled: true, forced: true },
    ]);
    // FORCE is back: the owner without a tenant sees no rows again.
    const [visible] = await scratch.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS "count" FROM user_active_periods`;
    expect(visible.count).toBe(0);
  });
});
