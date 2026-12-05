import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { Redis } from 'ioredis';
import type { TestProject } from 'vitest/node';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrls: { owner: string; app: string };
    redisUrl: string;
    /** The local Mailpit: its HTTP API and its SMTP listener, for tests that send real email. */
    mailpit: { apiUrl: string; smtpHost: string; smtpPort: number };
  }
}

/** The invitation flow test sends email over SMTP and reads it back from Mailpit's API. */
async function checkMailpit(apiUrl: string): Promise<void> {
  try {
    const response = await fetch(new URL('/api/v1/info', apiUrl), { signal: AbortSignal.timeout(3_000) });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
  } catch (error) {
    throw new Error(`Integration tests need Mailpit at ${apiUrl}. Start the mailpit service in infra/docker-compose.yml.`, {
      cause: error,
    });
  }
}

/** The auth tests need Redis for rate limits. Each test app uses its own key prefix, so runs do not collide. */
async function checkRedis(url: string): Promise<void> {
  const redis = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  try {
    await redis.connect();
    await redis.ping();
  } catch (error) {
    throw new Error('Integration tests need Redis at REDIS_URL. Start the redis service in infra/docker-compose.yml.', {
      cause: error,
    });
  } finally {
    redis.disconnect();
  }
}

function withDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/**
 * Creates a fresh database, applies every migration to it with `prisma migrate deploy` as the owner role,
 * and drops it after the run. Needs the owner role to have CREATEDB (local and CI only).
 */
export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  const ownerUrl = process.env.MIGRATION_DATABASE_URL;
  const appUrl = process.env.DATABASE_URL;
  const redisUrl = process.env.REDIS_URL;
  if (!ownerUrl || !appUrl || !redisUrl) {
    throw new Error(
      'Integration tests need MIGRATION_DATABASE_URL, DATABASE_URL, and REDIS_URL. Start the db and redis services in infra/docker-compose.yml and set all three in .env.',
    );
  }
  await checkRedis(redisUrl);
  const mailpit = {
    apiUrl: process.env.MAILPIT_URL ?? 'http://127.0.0.1:8025',
    smtpHost: process.env.MAILPIT_SMTP_HOST ?? '127.0.0.1',
    smtpPort: Number(process.env.MAILPIT_SMTP_PORT ?? 1025),
  };
  await checkMailpit(mailpit.apiUrl);

  const database = `tasktracker_test_${randomBytes(6).toString('hex')}`;
  const urls = { owner: withDatabase(ownerUrl, database), app: withDatabase(appUrl, database) };
  const admin = createPrismaClient(ownerUrl, { poolSize: 1 });
  // The owner role cannot terminate app_user's backends, so FORCE fails while a closed pool's connection is
  // still going away on the server. Wait for those to finish rather than fail the run.
  const teardown = async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
        break;
      } catch (error) {
        if (attempt >= 20 || !String(error).includes('permission denied to terminate process')) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    await admin.$disconnect();
  };

  await admin.$executeRawUnsafe(`CREATE DATABASE "${database}"`);
  try {
    const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
    execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      env: { ...process.env, MIGRATION_DATABASE_URL: urls.owner },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    await teardown();
    const { stdout = '', stderr = '' } = error as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`prisma migrate deploy failed:\n${stdout.toString()}${stderr.toString()}`, { cause: error });
  }

  project.provide('databaseUrls', urls);
  project.provide('redisUrl', redisUrl);
  project.provide('mailpit', mailpit);
  return teardown;
}
