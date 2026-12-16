import { randomUUID } from 'node:crypto';
import { normalizeIdentifier } from '../auth/identifier.js';
import { writeAudit } from '../audit/audit.repository.js';
import { isIanaTimezone } from '../common/timezone.js';
import type { PrismaClient, Tenant } from '../generated/prisma/client.js';
import { runInTenant } from '../prisma/prisma.service.js';
import { assignDefaultEmployee, assignTenantAdmin, seedSystemRoles } from '../rbac/seed-system-roles.js';
import { seedTaskStatuses } from '../tasks/seed-task-statuses.js';
import { invitationExpiry } from '../users/invitation/invitation.js';

export interface FirstAdminInput {
  email: string;
  name: string;
}

export interface CreateTenantInput {
  name: string;
  slug: string;
  timezone: string;
  /**
   * The first user. Created INVITED with the Tenant Admin role and the default Employee role; they set a
   * password with the reset flow.
   */
  admin?: FirstAdminInput;
}

export type CreatedTenant = Tenant & { adminUserId: string | null };

export class InvalidTenantInputError extends Error {
  constructor(readonly field: 'name' | 'slug' | 'timezone' | 'adminEmail' | 'adminName') {
    super(`Invalid tenant ${field}`);
    this.name = 'InvalidTenantInputError';
  }
}

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  const validated: CreateTenantInput = { name, slug: input.slug, timezone: input.timezone };
  if (input.admin) {
    const identifier = normalizeIdentifier(input.admin.email);
    if (!identifier || !('email' in identifier) || !EMAIL_PATTERN.test(identifier.email)) {
      throw new InvalidTenantInputError('adminEmail');
    }
    const adminName = input.admin.name.trim();
    if (adminName.length === 0 || adminName.length > 200) {
      throw new InvalidTenantInputError('adminName');
    }
    validated.admin = { email: identifier.email, name: adminName };
  }
  return validated;
}

/**
 * Creates a tenant, its five system roles, its default task statuses, and optionally its first Tenant Admin, with audit entries, in
 * one transaction. Needs a client on the owner role (MIGRATION_DATABASE_URL): app_user cannot insert
 * tenants. The tenants policy only admits a row whose id matches app.tenant_id, so the id is generated here
 * and set as the tenant context first.
 */
export async function createTenant(owner: PrismaClient, input: CreateTenantInput): Promise<CreatedTenant> {
  const { name, slug, timezone, admin } = validateTenantInput(input);
  const id = randomUUID();
  return runInTenant(owner, id, async (tx) => {
    const tenant = await tx.tenant.create({ data: { id, name, slug, timezone, settings: {} } });
    await writeAudit(tx, {
      tenantId: id,
      actorType: 'SYSTEM',
      action: 'tenant.created',
      entityType: 'Tenant',
      entityId: id,
      after: { name, slug, timezone, status: tenant.status },
    });
    const roles = await seedSystemRoles(tx, id);
    await seedTaskStatuses(tx, id, 'tenant:create');
    if (!admin) {
      return { ...tenant, adminUserId: null };
    }
    const user = await tx.user.create({
      data: { tenantId: id, email: admin.email, name: admin.name, status: 'INVITED', invitationExpiresAt: invitationExpiry(new Date()) },
      select: { id: true, status: true },
    });
    await writeAudit(tx, {
      tenantId: id,
      actorType: 'SYSTEM',
      action: 'user.created',
      entityType: 'User',
      entityId: user.id,
      after: { status: user.status, source: 'tenant:create' },
    });
    await assignTenantAdmin(tx, id, user.id, roles.roleIds.TENANT_ADMIN, 'tenant:create');
    await assignDefaultEmployee(tx, id, user.id, roles.roleIds.EMPLOYEE, 'tenant:create');
    return { ...tenant, adminUserId: user.id };
  });
}
