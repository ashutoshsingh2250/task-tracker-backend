import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { unlockAccount } from '../auth/account-unlock.js';
import { AuthRepository } from '../auth/auth.repository.js';
import { normalizeIdentifier, normalizeSlug } from '../auth/identifier.js';
import { PrismaService } from '../prisma/prisma.service.js';

const USAGE = 'Usage: npm run user:unlock -- --tenant <slug> --email <email>';

/** Exit codes: 0 unlocked or not locked, 1 config error or not found, 2 bad arguments. */
async function main(): Promise<number> {
  const { values } = parseArgs({ options: { tenant: { type: 'string' }, email: { type: 'string' } } });
  const slug = values.tenant ? normalizeSlug(values.tenant) : null;
  const identifier = values.email ? normalizeIdentifier(values.email) : null;
  if (!slug || !identifier || !('email' in identifier)) {
    console.error(USAGE);
    return 2;
  }

  if (process.env.NODE_ENV !== 'production' && existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  // The application role is enough: the slug lookup and the update both go through RLS like the API.
  const url = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.DATABASE_URL);
  if (!url.success) {
    console.error('Invalid environment configuration: DATABASE_URL');
    return 1;
  }

  const prisma = new PrismaService(url.data);
  const repo = new AuthRepository();
  try {
    const tenantId = await prisma.tenantIdForSlug(slug);
    const user = tenantId ? await prisma.withTenant(tenantId, (tx) => repo.findUserByIdentifier(tx, identifier)) : null;
    if (!tenantId || !user) {
      console.error(`No user with that email in an active tenant ${slug}`);
      return 1;
    }
    const result = await unlockAccount(prisma, tenantId, user.id, { actorType: 'SYSTEM', source: 'cli' }, undefined, repo);
    console.log(result === 'unlocked' ? `Unlocked user ${user.id}` : `User ${user.id} was not locked`);
    return 0;
  } finally {
    await prisma.onModuleDestroy();
  }
}

process.exitCode = await main();
