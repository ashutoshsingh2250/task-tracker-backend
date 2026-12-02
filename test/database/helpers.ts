import { randomUUID } from 'node:crypto';
import { inject } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createPrismaClient, runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';

/** Owner role (migrations). Subject to RLS too, because every tenant table uses FORCE. */
export function ownerClient(): PrismaClient {
  return createPrismaClient(inject('databaseUrls').owner);
}

/** Application role, as the app connects. */
export function appClient(options: { poolSize?: number } = {}): PrismaClient {
  return createPrismaClient(inject('databaseUrls').app, options);
}

/** Inserts a tenant with one user and one punch, as the owner role. Fictional data only. */
export async function seedTenantWithPunch(owner: PrismaClient) {
  const tag = randomUUID().slice(0, 8);
  const tenant = await createTenant(owner, { name: `Test tenant ${tag}`, slug: `test-${tag}`, timezone: 'Asia/Kolkata' });
  return runInTenant(owner, tenant.id, async (tx) => {
    const user = await tx.user.create({
      data: { tenantId: tenant.id, email: `employee-${tag}@example.test`, name: `Test employee ${tag}` },
    });
    const punch = await tx.punch.create({
      data: {
        tenantId: tenant.id,
        userId: user.id,
        type: 'IN',
        lat: '18.520400',
        lng: '73.856700',
        withinGeofence: true,
        status: 'ACCEPTED',
        source: 'WEB',
      },
    });
    return { tenant, user, punch };
  });
}
