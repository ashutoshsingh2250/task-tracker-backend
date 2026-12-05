import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';
import { deployTo, migrationSection, migrationStatements, scratchUrl } from './migration-scratch.js';

const MIGRATION_NAME = '20261206130000_regularization_supersession';
const MIGRATION = `prisma/migrations/${MIGRATION_NAME}/migration.sql`;
const IN_FORCE_INDEX = `CREATE UNIQUE INDEX "regularization_requests_one_in_force_key" ON "regularization_requests" ("userId", "workDate") WHERE "status" = 'APPROVED' AND "supersededByRequestId" IS NULL`;

const backfillStatements = () => migrationStatements(MIGRATION, 'supersession backfill');
/** The row security check, one DO statement. */
const rowSecurityCheck = () => migrationSection(MIGRATION, 'row security check').trim();

/**
 * The supersession backfill and row security check in migration regularization_supersession, run twice in a
 * scratch database. The shared test database cannot be used: the backfill updates every tenant's requests.
 */
describe('Regularization supersession backfill (migration regularization_supersession)', () => {
  const database = `tasktracker_supersede_${randomBytes(6).toString('hex')}`;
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
      SELECT relrowsecurity AS "enabled", relforcerowsecurity AS "forced" FROM pg_class WHERE oid = '"regularization_requests"'::regclass`;
    return row;
  };

  it('chains earlier approvals of a date to the next one across tenants, once, and restores FORCE both times', async () => {
    expect(backfillStatements()).toEqual([
      'ALTER TABLE "regularization_requests" NO FORCE ROW LEVEL SECURITY',
      expect.stringMatching(/^WITH ordered AS \([\s\S]+UPDATE "regularization_requests" r SET "supersededByRequestId" = o\.next[\s\S]+"supersededByRequestId" IS NULL$/),
      'ALTER TABLE "regularization_requests" FORCE ROW LEVEL SECURITY',
    ]);

    // Back to the state the previous version could leave: several approved requests in force for one date.
    await scratch.$executeRawUnsafe('DROP INDEX "regularization_requests_one_in_force_key"');
    const tag = randomUUID().slice(0, 8);
    const seed = async (label: string) => {
      const tenant = await createTenant(scratch, { name: `Supersede ${label} ${tag}`, slug: `supersede-${label}-${tag}`, timezone: 'Asia/Kolkata' });
      return runInTenant(scratch, tenant.id, async (tx) => {
        const user = await tx.user.create({ data: { tenantId: tenant.id, email: `${label}-${tag}@example.test`, name: `Supersede ${label}`, status: 'ACTIVE' } });
        const request = async (workDate: string, status: 'APPROVED' | 'REJECTED', reviewedAt: string) => {
          const created = await tx.regularizationRequest.create({
            data: {
              tenantId: tenant.id,
              userId: user.id,
              workDate: new Date(workDate),
              correctionType: 'WRONG_TIMES',
              proposedIn: new Date(`${workDate}T03:30:00Z`),
              proposedOut: new Date(`${workDate}T12:30:00Z`),
              reason: 'Fictional reason for the backfill test',
              status,
              reviewedAt: new Date(reviewedAt),
              reviewNote: status === 'REJECTED' ? 'Not supported' : null,
            },
          });
          return created.id;
        };
        // Created out of approval order: the chain follows reviewedAt.
        const third = await request('2026-11-02', 'APPROVED', '2026-11-06T05:00:00Z');
        const first = await request('2026-11-02', 'APPROVED', '2026-11-04T05:00:00Z');
        const second = await request('2026-11-02', 'APPROVED', '2026-11-05T05:00:00Z');
        const rejected = await request('2026-11-02', 'REJECTED', '2026-11-07T05:00:00Z');
        const alone = await request('2026-11-03', 'APPROVED', '2026-11-04T05:00:00Z');
        return { tenantId: tenant.id, first, second, third, rejected, alone };
      });
    };
    const tenants = [await seed('a'), await seed('b')];
    const supersededBy = async () => {
      const rows: Record<string, string | null> = {};
      for (const { tenantId } of tenants) {
        const found = await runInTenant(scratch, tenantId, (tx) => tx.regularizationRequest.findMany({ select: { id: true, supersededByRequestId: true } }));
        for (const row of found) {
          rows[row.id] = row.supersededByRequestId;
        }
      }
      return rows;
    };
    const expected: Record<string, string | null> = {};
    for (const s of tenants) {
      Object.assign(expected, { [s.first]: s.second, [s.second]: s.third, [s.third]: null, [s.rejected]: null, [s.alone]: null });
    }

    // First run: two earlier approvals per tenant are linked, although the owner has no tenant set.
    expect(await runBackfill()).toEqual([0, 4, 0]);
    expect(await supersededBy()).toEqual(expected);
    expect(await forced()).toEqual({ enabled: true, forced: true });

    // Second run: the UPDATE matches nothing, the check still passes, nothing changes.
    expect(await runBackfill()).toEqual([0, 0, 0]);
    expect(await supersededBy()).toEqual(expected);
    expect(await forced()).toEqual({ enabled: true, forced: true });

    // One approved request per date is in force, so the index the migration creates next now builds.
    await scratch.$executeRawUnsafe(IN_FORCE_INDEX);

    // FORCE is back: the owner without a tenant sees no requests.
    const [visible] = await scratch.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS "count" FROM regularization_requests`;
    expect(visible.count).toBe(0);

    // Prisma records the migration as applied, so deploying again runs nothing.
    expect(deployTo(database)).toMatch(/No pending migrations to apply/);
    const [ledger] = await scratch.$queryRaw<{ applied: number }[]>`
      SELECT count(*)::int AS "applied" FROM _prisma_migrations WHERE migration_name = ${MIGRATION_NAME} AND finished_at IS NOT NULL AND rolled_back_at IS NULL`;
    expect(ledger.applied).toBe(1);
  }, 120_000);
});
