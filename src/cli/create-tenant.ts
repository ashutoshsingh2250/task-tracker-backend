import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/prisma.service.js';
import { createTenant, InvalidTenantInputError } from '../tenants/create-tenant.js';

const USAGE =
  'Usage: npm run tenant:create -- --name "<name>" --slug <slug> --timezone <IANA timezone> --admin-email <email> --admin-name "<name>"';

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      name: { type: 'string' },
      slug: { type: 'string' },
      timezone: { type: 'string' },
      'admin-email': { type: 'string' },
      'admin-name': { type: 'string' },
    },
  });
  const adminEmail = values['admin-email'];
  const adminName = values['admin-name'];
  if (!values.name || !values.slug || !values.timezone || !adminEmail || !adminName) {
    console.error(USAGE);
    return 2;
  }

  if (process.env.NODE_ENV !== 'production' && existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const url = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.MIGRATION_DATABASE_URL);
  if (!url.success) {
    console.error('Invalid environment configuration: MIGRATION_DATABASE_URL');
    return 1;
  }

  const owner = createPrismaClient(url.data, { poolSize: 1 });
  try {
    const tenant = await createTenant(owner, {
      name: values.name,
      slug: values.slug,
      timezone: values.timezone,
      admin: { email: adminEmail, name: adminName },
    });
    console.log(`Created tenant ${tenant.slug} (${tenant.id}) with the five system roles`);
    console.log(
      `Tenant Admin ${tenant.adminUserId} is INVITED: they set a password with "Forgot password" on /t/${tenant.slug}/login`,
    );
    return 0;
  } catch (error) {
    if (error instanceof InvalidTenantInputError) {
      console.error(`${error.message}. ${USAGE}`);
      return 2;
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      console.error(`A tenant with the slug ${values.slug} already exists`);
      return 1;
    }
    throw error;
  } finally {
    await owner.$disconnect();
  }
}

process.exitCode = await main();
