import type { OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { type Prisma, PrismaClient } from '../generated/prisma/client.js';
import { serialTransactions } from './serial-transactions.js';

export type TenantTransaction = Prisma.TransactionClient;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InvalidTenantIdError extends Error {
  constructor() {
    super('Tenant ID must be a UUID');
    this.name = 'InvalidTenantIdError';
  }
}

export function createPrismaClient(connectionString: string, options: { poolSize?: number } = {}): PrismaClient {
  return new PrismaClient({ adapter: serialTransactions(new PrismaPg({ connectionString, max: options.poolSize })) });
}

/**
 * Runs fn in one interactive transaction with app.tenant_id set for that transaction only, so the
 * tenant_isolation RLS policy limits every query in fn to the tenant. The setting is transaction-local
 * (set_config's third argument), so it never leaks to the next user of a pooled connection.
 *
 * Await each query on tx before starting the next: never Promise.all over tx. A transaction is one
 * connection, so concurrent queries only queue (and pg 9 rejects them). ESLint enforces this.
 */
export async function runInTenant<T>(
  client: PrismaClient,
  tenantId: string,
  fn: (tx: TenantTransaction) => Promise<T>,
  options: TenantTransactionOptions = {},
): Promise<T> {
  if (!UUID_PATTERN.test(tenantId)) {
    throw new InvalidTenantIdError();
  }
  return client.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return fn(tx);
  }, options);
}

export interface TenantTransactionOptions {
  /** Milliseconds before Prisma rolls the transaction back. Prisma's default is 5000. */
  timeout?: number;
}

/** The only way the app reaches tenant data. Connects as app_user (DATABASE_URL), which RLS always applies to. */
export class PrismaService implements OnModuleDestroy {
  private readonly client: PrismaClient;

  constructor(databaseUrl: string) {
    this.client = createPrismaClient(databaseUrl);
  }

  withTenant<T>(tenantId: string, fn: (tx: TenantTransaction) => Promise<T>, options?: TenantTransactionOptions): Promise<T> {
    return runInTenant(this.client, tenantId, fn, options);
  }

  /**
   * Resolves an active tenant's slug before any tenant context exists, through the SECURITY DEFINER
   * function tenant_id_for_slug (migration auth). Returns only the id, or null.
   */
  async tenantIdForSlug(slug: string): Promise<string | null> {
    const rows = await this.client.$queryRaw<{ id: string | null }[]>`SELECT public.tenant_id_for_slug(${slug}) AS id`;
    return rows[0]?.id ?? null;
  }

  /** Ids of active tenants, for the worker's scheduled jobs, through the SECURITY DEFINER function active_tenant_ids. */
  async activeTenantIds(): Promise<string[]> {
    const rows = await this.client.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM public.active_tenant_ids() AS id`;
    return rows.map((row) => row.id);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.$disconnect();
  }
}
