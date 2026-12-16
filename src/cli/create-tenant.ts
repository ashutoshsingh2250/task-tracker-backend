import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { Prisma } from '../generated/prisma/client.js';
import { createPrismaClient } from '../prisma/prisma.service.js';
import { createTenant, InvalidTenantInputError } from '../tenants/create-tenant.js';
import { QueueInvitationDispatcher, USER_INVITATION_QUEUE, type InvitationJob } from '../users/invitation/invitation.js';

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
  const redisUrl = z.url({ protocol: /^rediss?$/ }).safeParse(process.env.REDIS_URL);
  if (!redisUrl.success) {
    console.error('Invalid environment configuration: REDIS_URL');
    return 1;
  }

  const owner = createPrismaClient(url.data, { poolSize: 1 });
  const invitationQueue = new Queue<InvitationJob>(USER_INVITATION_QUEUE, { connection: { url: redisUrl.data } });
  let createdTenant: Awaited<ReturnType<typeof createTenant>> | null = null;
  try {
    await invitationQueue.waitUntilReady();
    const tenant = await createTenant(owner, {
      name: values.name,
      slug: values.slug,
      timezone: values.timezone,
      admin: { email: adminEmail, name: adminName },
    });
    createdTenant = tenant;
    if (tenant.adminUserId) {
      await new QueueInvitationDispatcher(invitationQueue).dispatch({ tenantId: tenant.id, userId: tenant.adminUserId });
    }
    console.log(`Created tenant ${tenant.slug} (${tenant.id}) with the five system roles`);
    console.log(`Tenant Admin ${tenant.adminUserId} is INVITED; their setup email is queued for delivery.`);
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
    if (createdTenant) {
      console.error(`Tenant ${createdTenant.slug} was created, but the invitation could not be queued. Do not rerun tenant:create. Ask the admin to use Forgot password at /t/${createdTenant.slug}/login.`);
      return 1;
    }
    throw error;
  } finally {
    await invitationQueue.close();
    await owner.$disconnect();
  }
}

process.exitCode = await main();
