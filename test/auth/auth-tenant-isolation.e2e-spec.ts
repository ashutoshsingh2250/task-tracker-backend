import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PrismaService, runInTenant } from '../../src/prisma/prisma.service.js';
import { appClient, ownerClient } from '../database/helpers.js';
import { seedTenant, seedUser } from '../support/auth-fixtures.js';

const hex = () => randomBytes(32).toString('hex');

/** Writes one session, OTP, and recovery code for a new tenant, as the owner role. */
async function seedAuthRows(owner: PrismaClient) {
  const tenant = await seedTenant(owner);
  const user = await seedUser(owner, tenant.id);
  const rows = await runInTenant(owner, tenant.id, async (tx) => ({
    session: await tx.session.create({
      data: { tenantId: tenant.id, userId: user.id, tokenHash: hex(), expiresAt: new Date(Date.now() + 3_600_000) },
    }),
    otp: await tx.otpCode.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        purpose: 'PASSWORD_RESET',
        channel: 'EMAIL',
        codeHash: hex(),
        expiresAt: new Date(Date.now() + 600_000),
      },
    }),
    recovery: await tx.mfaRecoveryCode.create({ data: { tenantId: tenant.id, userId: user.id, codeHash: hex() } }),
  }));
  return { tenant, user, ...rows };
}

describe('Auth tables are isolated by tenant', () => {
  let owner: PrismaClient;
  let prisma: PrismaService;
  let a: Awaited<ReturnType<typeof seedAuthRows>>;
  let b: Awaited<ReturnType<typeof seedAuthRows>>;

  beforeAll(async () => {
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
    a = await seedAuthRows(owner);
    b = await seedAuthRows(owner);
  });

  afterAll(async () => {
    await Promise.all([owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it("does not let tenant B read tenant A's sessions, OTP codes, or recovery codes", async () => {
    const seen = await prisma.withTenant(b.tenant.id, async (tx) => ({
      session: await tx.session.findUnique({ where: { tokenHash: a.session.tokenHash } }),
      sessions: await tx.session.findMany(),
      otps: await tx.otpCode.findMany(),
      recovery: await tx.mfaRecoveryCode.findMany(),
    }));
    expect(seen.session).toBeNull();
    expect(seen.sessions.map((s) => s.id)).toEqual([b.session.id]);
    expect(seen.otps.map((o) => o.id)).toEqual([b.otp.id]);
    expect(seen.recovery.map((r) => r.id)).toEqual([b.recovery.id]);
  });

  it("does not let tenant B update or delete tenant A's rows", async () => {
    const result = await prisma.withTenant(b.tenant.id, async (tx) => ({
      sessions: await tx.session.updateMany({ where: { id: a.session.id }, data: { revokedAt: new Date() } }),
      otps: await tx.otpCode.updateMany({ where: { id: a.otp.id }, data: { attempts: 99 } }),
      recovery: await tx.mfaRecoveryCode.deleteMany({ where: { id: a.recovery.id } }),
    }));
    expect(result).toEqual({ sessions: { count: 0 }, otps: { count: 0 }, recovery: { count: 0 } });

    const unchanged = await prisma.withTenant(a.tenant.id, async (tx) => ({
      session: await tx.session.findUniqueOrThrow({ where: { id: a.session.id } }),
      otp: await tx.otpCode.findUniqueOrThrow({ where: { id: a.otp.id } }),
      recovery: await tx.mfaRecoveryCode.findUnique({ where: { id: a.recovery.id } }),
    }));
    expect(unchanged.session.revokedAt).toBeNull();
    expect(unchanged.otp.attempts).toBe(0);
    expect(unchanged.recovery).not.toBeNull();
  });

  it("does not let tenant B write rows into tenant A", async () => {
    await expect(
      prisma.withTenant(b.tenant.id, (tx) =>
        tx.session.create({ data: { tenantId: a.tenant.id, userId: a.user.id, tokenHash: hex(), expiresAt: new Date() } }),
      ),
    ).rejects.toThrow(/row-level security policy/);
  });

  it('returns no rows without a tenant context', async () => {
    const app = appClient();
    try {
      await expect(app.session.findMany()).resolves.toEqual([]);
      await expect(app.otpCode.findMany()).resolves.toEqual([]);
      await expect(app.mfaRecoveryCode.findMany()).resolves.toEqual([]);
    } finally {
      await app.$disconnect();
    }
  });

  it('does not let app_user delete OTP codes', async () => {
    await expect(prisma.withTenant(a.tenant.id, (tx) => tx.otpCode.deleteMany({}))).rejects.toThrow(
      /permission denied for table otp_codes/,
    );
  });
});

describe('Tenant slug lookup (tenant_id_for_slug)', () => {
  let owner: PrismaClient;
  let prisma: PrismaService;

  beforeAll(() => {
    owner = ownerClient();
    prisma = new PrismaService(inject('databaseUrls').app);
  });

  afterAll(async () => {
    await Promise.all([owner.$disconnect(), prisma.onModuleDestroy()]);
  });

  it('resolves an active tenant and nothing else', async () => {
    const active = await seedTenant(owner);
    const suspended = await seedTenant(owner);
    await runInTenant(owner, suspended.id, (tx) => tx.tenant.update({ where: { id: suspended.id }, data: { status: 'SUSPENDED' } }));

    await expect(prisma.tenantIdForSlug(active.slug)).resolves.toBe(active.id);
    await expect(prisma.tenantIdForSlug(suspended.slug)).resolves.toBeNull();
    await expect(prisma.tenantIdForSlug('no-such-tenant')).resolves.toBeNull();
    await expect(prisma.tenantIdForSlug("x' OR '1'='1")).resolves.toBeNull();
  });

  it('does not open the tenants table to app_user, even with the directory flag set', async () => {
    await seedTenant(owner);
    const rows = await prisma.withTenant('00000000-0000-4000-8000-000000000000', async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`;
      return tx.tenant.findMany();
    });
    expect(rows).toEqual([]);
  });

  it('leaves app_user with only its own tenant row, and none without a context, after the auth migration', async () => {
    const a = await seedTenant(owner);
    await seedTenant(owner);
    const ownRows = await prisma.withTenant(a.id, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`;
      await tx.$queryRaw`SELECT public.tenant_id_for_slug(${a.slug})`;
      return tx.tenant.findMany({ select: { id: true } });
    });
    expect(ownRows).toEqual([{ id: a.id }]);

    const app = appClient({ poolSize: 1 });
    try {
      const [, withoutContext] = await app.$transaction([
        app.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`,
        app.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM "tenants"`,
      ]);
      expect(withoutContext[0].count).toBe(0);
    } finally {
      await app.$disconnect();
    }
  });

  it('keeps the directory flag transaction-local, so it never survives on a pooled connection', async () => {
    const tenant = await seedTenant(owner);
    // One connection, so every query below runs on the same server session.
    const app = appClient({ poolSize: 1 });
    const flag = async () =>
      (await app.$queryRaw<{ flag: string | null }[]>`SELECT current_setting('app.tenant_directory', true) AS flag`)[0].flag;
    const sessionPid = async () => (await app.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
    try {
      const pid = await sessionPid();

      // The function called on its own, in an implicit transaction.
      await app.$queryRaw`SELECT public.tenant_id_for_slug(${tenant.slug})`;
      expect(await flag()).not.toBe('on');

      // A transaction that sets the flag itself and commits: set_config(..., true) ends with the transaction.
      await app.$transaction([app.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`]);
      expect(await flag()).not.toBe('on');

      // A transaction that fails after the function ran: the rollback reverts the flag too.
      await expect(
        app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.tenant_directory', 'on', true)`;
          await tx.$queryRaw`SELECT public.tenant_id_for_slug(${tenant.slug})`;
          throw new Error('rolled back');
        }),
      ).rejects.toThrow('rolled back');
      expect(await flag()).not.toBe('on');

      expect(await sessionPid()).toBe(pid);
    } finally {
      await app.$disconnect();
    }
  });

  it('clears the directory flag before it returns', async () => {
    const tenant = await seedTenant(owner);
    const app = appClient({ poolSize: 1 });
    try {
      const [, after] = await app.$transaction([
        app.$queryRaw`SELECT public.tenant_id_for_slug(${tenant.slug})`,
        app.$queryRaw<{ flag: string | null }[]>`SELECT current_setting('app.tenant_directory', true) AS flag`,
      ]);
      expect(after[0].flag).toBe('');
    } finally {
      await app.$disconnect();
    }
  });
});
