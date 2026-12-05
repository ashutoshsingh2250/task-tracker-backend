import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient, seedTenantWithPunch } from './helpers.js';

type Seeded = Awaited<ReturnType<typeof seedTenantWithPunch>>;

describe('Tenant row isolation', () => {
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

  it('lets a tenant read and update only its own row', async () => {
    const [rows, updated] = await prisma.withTenant(b.tenant.id, async (tx) => [
      await tx.tenant.findMany(),
      await tx.tenant.updateMany({ data: { timezone: 'Asia/Kolkata' } }),
    ] as const);
    expect(rows.map((t) => t.id)).toEqual([b.tenant.id]);
    expect(updated.count).toBe(1);
  });

  it("does not let tenant B read tenant A's row", async () => {
    const [byId, bySlug] = await prisma.withTenant(b.tenant.id, async (tx) => [
      await tx.tenant.findUnique({ where: { id: a.tenant.id } }),
      await tx.tenant.findUnique({ where: { slug: a.tenant.slug } }),
    ]);
    expect(byId).toBeNull();
    expect(bySlug).toBeNull();
  });

  it("does not let tenant B update tenant A's row", async () => {
    const updated = await prisma.withTenant(b.tenant.id, (tx) =>
      tx.tenant.updateMany({ where: { id: a.tenant.id }, data: { name: 'Taken over' } }),
    );
    expect(updated.count).toBe(0);

    const unchanged = await prisma.withTenant(a.tenant.id, (tx) => tx.tenant.findUnique({ where: { id: a.tenant.id } }));
    expect(unchanged?.name).toBe(a.tenant.name);
  });

  it("does not let a tenant move its row to another tenant's id", async () => {
    await expect(
      prisma.withTenant(b.tenant.id, (tx) =>
        tx.$executeRaw`UPDATE "tenants" SET "id" = ${a.tenant.id}::uuid WHERE "id" = ${b.tenant.id}::uuid`,
      ),
    ).rejects.toThrow(/row-level security policy/);
  });

  it('returns no rows without a tenant context', async () => {
    const app = appClient();
    try {
      await expect(app.tenant.findMany()).resolves.toEqual([]);
    } finally {
      await app.$disconnect();
    }
  });

  it('does not let app_user create tenants', async () => {
    await expect(
      prisma.withTenant(b.tenant.id, (tx) =>
        tx.tenant.create({ data: { id: b.tenant.id, name: 'Extra', slug: `extra-${b.tenant.slug}`, timezone: 'UTC', settings: {} } }),
      ),
    ).rejects.toThrow(/permission denied for table tenants/);
  });
});
