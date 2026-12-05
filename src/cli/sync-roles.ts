import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { normalizeSlug } from '../auth/identifier.js';
import { createPrismaClient } from '../prisma/prisma.service.js';
import { SyncTargetNotFoundError, syncSystemRoles } from '../rbac/sync-system-roles.js';

const USAGE = 'Usage: npm run roles:sync [-- --tenant <slug> [--admin-email <email>]]';

/**
 * Backfills the five system roles in every existing tenant, and can make an existing user the Tenant Admin.
 * Exit codes: 0 done, 1 config error or not found, 2 bad arguments.
 */
async function main(): Promise<number> {
  const { values } = parseArgs({ options: { tenant: { type: 'string' }, 'admin-email': { type: 'string' } } });
  const slug = values.tenant === undefined ? undefined : normalizeSlug(values.tenant);
  const adminEmail = values['admin-email'];
  if (slug === null || (adminEmail !== undefined && (!slug || !adminEmail.includes('@')))) {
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
    const reports = await syncSystemRoles(owner, { tenantSlug: slug, adminEmail });
    for (const report of reports) {
      const changes = [
        report.created.length ? `created ${report.created.join(', ')}` : '',
        report.updated.length ? `updated ${report.updated.join(', ')}` : '',
        report.adminAssigned ? 'assigned Tenant Admin' : '',
        report.employeeRolesAdded ? `gave ${report.employeeRolesAdded} user(s) the Employee role` : '',
        report.taskStatusesSeeded ? `created ${report.taskStatusesSeeded} default task status(es)` : '',
      ].filter(Boolean);
      console.log(`${report.slug}: ${changes.join('; ') || 'up to date'}`);
      if (report.tenantAdmins === 0) {
        console.warn(`${report.slug}: no Tenant Admin. Run again with --tenant ${report.slug} --admin-email <email>`);
      }
    }
    console.log(`Synced ${reports.length} tenant(s)`);
    return 0;
  } catch (error) {
    if (error instanceof SyncTargetNotFoundError) {
      console.error(error.message);
      return 1;
    }
    throw error;
  } finally {
    await owner.$disconnect();
  }
}

process.exitCode = await main();
