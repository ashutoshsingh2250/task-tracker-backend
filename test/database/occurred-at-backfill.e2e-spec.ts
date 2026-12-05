import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';
import { deployTo, migrationSection, migrationStatements, scratchUrl } from './migration-scratch.js';

const MIGRATION_NAME = '20261205233000_regularization_requests';
const MIGRATION = `prisma/migrations/${MIGRATION_NAME}/migration.sql`;

const backfillStatements = () => migrationStatements(MIGRATION, 'punches occurredAt backfill');
/** The row security check, one DO statement. */
const rowSecurityCheck = () => migrationSection(MIGRATION, 'row security check').trim();

/**
 * The punches occurredAt backfill and row security check in migration regularization_requests, run twice in
 * a scratch database. The shared test database cannot be used: the backfill updates every tenant's punches.
 */
describe('Punch occurredAt backfill (migration regularization_requests)', () => {
  const database = `tasktracker_occurred_${randomBytes(6).toString('hex')}`;
  let admin: PrismaClient;
  let scratch: PrismaClient;

  beforeAll(async () => {
    admin = ownerClient();
    await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
    deployTo(database);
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

  /** The backfill section and the check, as the migration runs them, in one transaction. Returns the rows each statement changed. */
  const runBackfill = () =>
    scratch.$transaction(async (tx) => {
      const changed: number[] = [];
      for (const statement of backfillStatements()) {
        changed.push(await tx.$executeRawUnsafe(statement));
      }
      await tx.$executeRawUnsafe(rowSecurityCheck());
      return changed;
    });

  const forced = async () => {
    const [row] = await scratch.$queryRaw<{ enabled: boolean; forced: boolean }[]>`
      SELECT relrowsecurity AS "enabled", relforcerowsecurity AS "forced" FROM pg_class WHERE oid = '"punches"'::regclass`;
    return row;
  };

  it('fills occurredAt from serverTime across tenants once, is a no-op the second time, and restores FORCE both times', async () => {
    expect(backfillStatements()).toEqual([
      'ALTER TABLE "punches" NO FORCE ROW LEVEL SECURITY',
      'UPDATE "punches" SET "occurredAt" = "serverTime" WHERE "occurredAt" IS NULL',
      'ALTER TABLE "punches" FORCE ROW LEVEL SECURITY',
    ]);

    const tag = randomUUID().slice(0, 8);
    const seed = async (label: string) => {
      const tenant = await createTenant(scratch, { name: `Occurred ${label} ${tag}`, slug: `occurred-${label}-${tag}`, timezone: 'Asia/Kolkata' });
      return runInTenant(scratch, tenant.id, async (tx) => {
        const user = await tx.user.create({ data: { tenantId: tenant.id, email: `${label}-${tag}@example.test`, name: `Occurred ${label}`, status: 'ACTIVE' } });
        const device = (type: 'IN' | 'OUT', serverTime: string) =>
          tx.punch.create({
            data: {
              tenantId: tenant.id,
              userId: user.id,
              type,
              serverTime: new Date(serverTime),
              lat: '18.520400',
              lng: '73.856700',
              accuracyM: 10,
              withinGeofence: true,
              status: 'ACCEPTED',
              flags: [],
              source: 'WEB',
              idempotencyKey: randomUUID(),
              workDate: new Date('2026-11-02'),
            },
          });
        await device('IN', '2026-11-02T03:31:00Z');
        await device('OUT', '2026-11-02T12:29:00Z');
        const request = await tx.regularizationRequest.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            workDate: new Date('2026-11-03'),
            correctionType: 'MISSED_BOTH',
            proposedIn: new Date('2026-11-03T03:30:00Z'),
            proposedOut: new Date('2026-11-03T12:30:00Z'),
            reason: 'Fictional reason for the backfill test',
          },
        });
        // A regularization punch's occurredAt is not its serverTime; the backfill must leave it alone.
        await tx.punch.create({
          data: {
            tenantId: tenant.id,
            userId: user.id,
            type: 'IN',
            serverTime: new Date('2026-11-04T06:00:00Z'),
            occurredAt: new Date('2026-11-03T03:30:00Z'),
            status: 'ACCEPTED',
            flags: [],
            source: 'REGULARIZATION',
            workDate: new Date('2026-11-03'),
            regularizationRequestId: request.id,
          },
        });
        return tenant.id;
      });
    };
    const tenants = [await seed('a'), await seed('b')];

    // Back to the state before the migration's SET NOT NULL: device punches without occurredAt.
    await scratch.$executeRawUnsafe('ALTER TABLE "punches" ALTER COLUMN "occurredAt" DROP NOT NULL');
    for (const tenantId of tenants) {
      await runInTenant(scratch, tenantId, (tx) => tx.$executeRaw`UPDATE punches SET "occurredAt" = NULL WHERE source <> 'REGULARIZATION'`);
    }
    const punchesOf = async () => {
      const rows: { tenantId: string; source: string; serverTime: Date; occurredAt: Date | null }[] = [];
      for (const tenantId of tenants) {
        rows.push(
          ...(await runInTenant(scratch, tenantId, (tx) =>
            tx.$queryRaw<{ tenantId: string; source: string; serverTime: Date; occurredAt: Date | null }[]>`
              SELECT "tenantId"::text AS "tenantId", source::text AS source, "serverTime", "occurredAt" FROM punches ORDER BY "serverTime", id`,
          )),
        );
      }
      return rows;
    };
    expect((await punchesOf()).filter((p) => p.occurredAt === null)).toHaveLength(4);

    // First run: both tenants' device punches are filled, although the owner has no tenant set.
    expect(await runBackfill()).toEqual([0, 4, 0]);
    const after = await punchesOf();
    expect(after).toHaveLength(6);
    for (const punch of after) {
      expect(punch.occurredAt).toEqual(punch.source === 'REGULARIZATION' ? new Date('2026-11-03T03:30:00Z') : punch.serverTime);
    }
    expect(await forced()).toEqual({ enabled: true, forced: true });

    // Second run: the UPDATE matches nothing, the check still passes, nothing changes.
    expect(await runBackfill()).toEqual([0, 0, 0]);
    expect(await punchesOf()).toEqual(after);
    expect(await forced()).toEqual({ enabled: true, forced: true });
    await scratch.$executeRawUnsafe('ALTER TABLE "punches" ALTER COLUMN "occurredAt" SET NOT NULL');

    // FORCE is back: the owner without a tenant sees no punches.
    const [visible] = await scratch.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS "count" FROM punches`;
    expect(visible.count).toBe(0);

    // Prisma records the migration as applied, so deploying again runs nothing.
    expect(deployTo(database)).toMatch(/No pending migrations to apply/);
    const [ledger] = await scratch.$queryRaw<{ applied: number }[]>`
      SELECT count(*)::int AS "applied" FROM _prisma_migrations WHERE migration_name = ${MIGRATION_NAME} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    expect(ledger.applied).toBe(1);
  }, 120_000);
});
