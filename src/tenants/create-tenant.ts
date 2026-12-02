import { randomUUID } from 'node:crypto';
import type { PrismaClient, Tenant } from '../generated/prisma/client.js';
import { runInTenant } from '../prisma/prisma.service.js';

export interface CreateTenantInput {
  name: string;
  slug: string;
  timezone: string;
}

export class InvalidTenantInputError extends Error {
  constructor(readonly field: keyof CreateTenantInput) {
    super(`Invalid tenant ${field}`);
    this.name = 'InvalidTenantInputError';
  }
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function validateTenantInput(input: CreateTenantInput): CreateTenantInput {
  const name = input.name.trim();
  if (name.length === 0 || name.length > 200) {
    throw new InvalidTenantInputError('name');
  }
  if (!SLUG_PATTERN.test(input.slug)) {
    throw new InvalidTenantInputError('slug');
  }
  if (!isIanaTimezone(input.timezone)) {
    throw new InvalidTenantInputError('timezone');
  }
  return { name, slug: input.slug, timezone: input.timezone };
}

// Intl.supportedValuesOf lists only ICU's canonical names (Asia/Calcutta, not Asia/Kolkata), so ask the formatter.
function isIanaTimezone(timezone: string): boolean {
  if (!/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*$/.test(timezone)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a tenant and its audit entry in one transaction. Needs a client on the owner role
 * (MIGRATION_DATABASE_URL): app_user cannot insert tenants. The tenants policy only admits a row whose id
 * matches app.tenant_id, so the id is generated here and set as the tenant context first.
 */
export async function createTenant(owner: PrismaClient, input: CreateTenantInput): Promise<Tenant> {
  const { name, slug, timezone } = validateTenantInput(input);
  const id = randomUUID();
  return runInTenant(owner, id, async (tx) => {
    const tenant = await tx.tenant.create({ data: { id, name, slug, timezone, settings: {} } });
    await tx.auditLog.create({
      data: {
        tenantId: id,
        actorType: 'SYSTEM',
        action: 'tenant.created',
        entityType: 'Tenant',
        entityId: id,
        after: { name, slug, timezone, status: tenant.status },
      },
    });
    return tenant;
  });
}
