import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { TestProject } from 'vitest/node';
import { createPrismaClient } from '../../src/prisma/prisma.service.js';

declare module 'vitest' {
  export interface ProvidedContext {
    databaseUrls: { owner: string; app: string };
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
  if (!ownerUrl || !appUrl) {
    throw new Error(
      'Database tests need MIGRATION_DATABASE_URL and DATABASE_URL. Start the db service in infra/docker-compose.yml and set both in .env.',
    );
  }

  const database = `tasktracker_test_${randomBytes(6).toString('hex')}`;
  const urls = { owner: withDatabase(ownerUrl, database), app: withDatabase(appUrl, database) };
  const admin = createPrismaClient(ownerUrl, { poolSize: 1 });
  const teardown = async () => {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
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
  return teardown;
}
