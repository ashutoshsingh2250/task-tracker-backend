import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { expect, inject } from 'vitest';

/** The text between `-- BEGIN <name>` and `-- END <name>` in a migration file. */
export function migrationSection(migrationFile: string, name: string): string {
  const sql = readFileSync(migrationFile, 'utf8');
  const start = sql.indexOf(`-- BEGIN ${name}`);
  const end = sql.indexOf(`-- END ${name}`);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return sql.slice(start, end);
}

/** A section as separate statements, comments dropped (Prisma runs one statement per call). */
export function migrationStatements(migrationFile: string, name: string): string[] {
  return migrationSection(migrationFile, name)
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** The owner URL of the test server, pointed at another database. */
export function scratchUrl(database: string): string {
  const url = new URL(inject('databaseUrls').owner);
  url.pathname = `/${database}`;
  return url.toString();
}

/** `prisma migrate deploy` into the database, optionally with another Prisma config file. Returns its output. */
export function deployTo(database: string, config?: string): string {
  const prismaCli = createRequire(import.meta.url).resolve('prisma/build/index.js');
  return execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy', ...(config ? ['--config', config] : [])], {
    env: { ...process.env, MIGRATION_DATABASE_URL: scratchUrl(database) },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString();
}
