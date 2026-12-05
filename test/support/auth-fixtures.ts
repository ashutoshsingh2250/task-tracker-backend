import { randomUUID } from 'node:crypto';
import { hashPassword } from '../../src/auth/password-hasher.js';
import type { PrismaClient, UserStatus } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';

/** Fictional data only. */
export const TEST_PASSWORD = 'correct horse battery staple';

export async function seedTenant(owner: PrismaClient, settings?: object) {
  const tag = randomUUID().slice(0, 8);
  const tenant = await createTenant(owner, { name: `Auth tenant ${tag}`, slug: `auth-${tag}`, timezone: 'Asia/Kolkata' });
  if (settings) {
    await runInTenant(owner, tenant.id, (tx) => tx.tenant.update({ where: { id: tenant.id }, data: { settings } }));
  }
  return tenant;
}

export async function seedUser(
  owner: PrismaClient,
  tenantId: string,
  options: { password?: string | null; status?: UserStatus; phone?: string } = {},
) {
  const tag = randomUUID().slice(0, 8);
  const password = options.password === undefined ? TEST_PASSWORD : options.password;
  const status = options.status ?? 'ACTIVE';
  return runInTenant(owner, tenantId, async (tx) =>
    tx.user.create({
      data: {
        tenantId,
        email: `user-${tag}@example.test`,
        phone: options.phone,
        name: `Test user ${tag}`,
        status,
        passwordHash: password === null ? null : await hashPassword(password),
        // An ACTIVE user has an open active period, as activation through the app gives one.
        activePeriods: status === 'ACTIVE' ? { create: { tenantId, startedAt: new Date() } } : undefined,
      },
    }),
  );
}

/** JSON of audit rows, for checking that no secret appears anywhere in them. Audit ids are BigInt. */
export function auditText(rows: unknown): string {
  return JSON.stringify(rows, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value));
}

export function auditActions(owner: PrismaClient, tenantId: string, entityId?: string) {
  return runInTenant(owner, tenantId, (tx) =>
    tx.auditLog.findMany({ where: entityId ? { entityId } : {}, orderBy: { id: 'asc' } }),
  );
}
