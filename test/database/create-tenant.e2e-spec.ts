import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { createTenant } from '../../src/tenants/create-tenant.js';
import { ownerClient } from './helpers.js';

describe('createTenant (owner role)', () => {
  let owner: PrismaClient;

  beforeAll(() => {
    owner = ownerClient();
  });

  afterAll(async () => {
    await owner.$disconnect();
  });

  it('creates the tenant and its audit entry in one transaction', async () => {
    const slug = `create-${randomUUID().slice(0, 8)}`;
    const tenant = await createTenant(owner, { name: ' Fictional Works ', slug, timezone: 'Asia/Kolkata' });

    expect(tenant).toMatchObject({ name: 'Fictional Works', slug, timezone: 'Asia/Kolkata', status: 'ACTIVE' });
    const audit = await runInTenant(owner, tenant.id, (tx) => tx.auditLog.findMany());
    expect(audit).toEqual([
      expect.objectContaining({ actorType: 'SYSTEM', action: 'tenant.created', entityType: 'Tenant', entityId: tenant.id }),
    ]);
  });

  it('rejects a duplicate slug and keeps the first tenant', async () => {
    const slug = `dup-${randomUUID().slice(0, 8)}`;
    const first = await createTenant(owner, { name: 'First', slug, timezone: 'UTC' });

    await expect(createTenant(owner, { name: 'Second', slug, timezone: 'UTC' })).rejects.toMatchObject({ code: 'P2002' });
    const kept = await runInTenant(owner, first.id, (tx) => tx.tenant.findUnique({ where: { slug } }));
    expect(kept?.name).toBe('First');
  });
});
