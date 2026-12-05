import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient, seedTenantWithPunch } from './helpers.js';

type Seeded = Awaited<ReturnType<typeof seedTenantWithPunch>>;

describe('Punch tenant isolation', () => {
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Seeded;
  let b: Seeded;

  beforeAll(async () => {
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedTenantWithPunch(owner);
    b = await seedTenantWithPunch(owner);
  });

  afterAll(async () => {
    await Promise.all([owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it("returns the tenant's own punches", async () => {
    const punches = await prisma.withTenant(a.tenant.id, (tx) => tx.punch.findMany());
    expect(punches.map((p) => p.id)).toEqual([a.punch.id]);
  });

  it("does not let tenant B read tenant A's punch", async () => {
    const [all, byId] = await prisma.withTenant(b.tenant.id, async (tx) => [
      await tx.punch.findMany(),
      await tx.punch.findUnique({ where: { id: a.punch.id } }),
    ] as const);
    expect(all.map((p) => p.id)).toEqual([b.punch.id]);
    expect(byId).toBeNull();
  });

  it("does not let tenant B update tenant A's punch", async () => {
    // app_user has no UPDATE on punches at all (append-only).
    await expect(
      prisma.withTenant(b.tenant.id, (tx) =>
        tx.punch.updateMany({ where: { id: a.punch.id }, data: { status: 'REJECTED' } }),
      ),
    ).rejects.toThrow(/permission denied for table punches/);

    // The owner role has UPDATE, and FORCE applies RLS to it, so tenant B's context still matches no rows.
    const updated = await runInTenant(owner, b.tenant.id, (tx) =>
      tx.punch.updateMany({ where: { id: a.punch.id }, data: { status: 'REJECTED' } }),
    );
    expect(updated.count).toBe(0);

    const unchanged = await prisma.withTenant(a.tenant.id, (tx) => tx.punch.findUnique({ where: { id: a.punch.id } }));
    expect(unchanged?.status).toBe('ACCEPTED');
  });

  it("does not let tenant B write a punch into tenant A", async () => {
    await expect(
      prisma.withTenant(b.tenant.id, (tx) =>
        tx.punch.create({
          data: {
            tenantId: a.tenant.id,
            userId: a.user.id,
            type: 'OUT',
            lat: '18.520400',
            lng: '73.856700',
            withinGeofence: true,
            status: 'ACCEPTED',
            source: 'WEB',
          },
        }),
      ),
    ).rejects.toThrow(/row-level security policy/);
  });

  it('returns no rows without a tenant context', async () => {
    const app = appClient();
    try {
      await expect(app.punch.findMany()).resolves.toEqual([]);
      await expect(app.punch.count()).resolves.toBe(0);
    } finally {
      await app.$disconnect();
    }
  });

  it('returns no rows without a tenant context on a connection that earlier ran withTenant', async () => {
    const app = appClient({ poolSize: 1 });
    try {
      await expect(runInTenant(app, a.tenant.id, (tx) => tx.punch.count())).resolves.toBe(1);
      await expect(app.punch.findMany()).resolves.toEqual([]);
    } finally {
      await app.$disconnect();
    }
  });
});
