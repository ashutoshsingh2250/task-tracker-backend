import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { writeAudit } from '../audit/audit.repository.js';
import { createPrismaClient, runInTenant } from '../prisma/prisma.service.js';

const USAGE = 'Usage: npm run org:seed-demo -- --tenant <slug> --confirm-local-demo-data';
const DEMO = {
  legalEntity: 'Demo — North Operations',
  site: 'Demo — North Plant',
  department: 'Demo — Operations',
  team: 'Demo — Day Shift',
  address: 'Sample location — not a real worksite',
  timezone: 'Asia/Kolkata',
};

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      tenant: { type: 'string' },
      'confirm-local-demo-data': { type: 'boolean', default: false },
    },
  });
  if (!values.tenant || !values['confirm-local-demo-data']) {
    console.error(USAGE);
    return 2;
  }
  if (process.env.NODE_ENV === 'production') {
    console.error('Demo organization data can only be seeded outside production.');
    return 2;
  }
  if (existsSync('.env')) process.loadEnvFile('.env');
  const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.DATABASE_URL);
  if (!databaseUrl.success) {
    console.error('Invalid environment configuration: DATABASE_URL');
    return 1;
  }

  const client = createPrismaClient(databaseUrl.data, { poolSize: 1 });
  try {
    const rows = await client.$queryRaw<{ id: string | null }[]>`SELECT public.tenant_id_for_slug(${values.tenant}) AS id`;
    const tenantId = rows[0]?.id;
    if (!tenantId) {
      console.error(`No active tenant found for slug: ${values.tenant}`);
      return 1;
    }
    const result = await runInTenant(client, tenantId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`org-structure:${tenantId}`}, 0))`;

      let entity = await tx.legalEntity.findFirst({ where: { tenantId, name: DEMO.legalEntity, deletedAt: null } });
      if (!entity) {
        entity = await tx.legalEntity.create({ data: { tenantId, name: DEMO.legalEntity } });
        await writeAudit(tx, { tenantId, actorType: 'SYSTEM', action: 'legal_entity.created', entityType: 'LegalEntity', entityId: entity.id, after: { id: entity.id, name: entity.name }, meta: { requestId: 'local-demo-org-seed' } });
      }

      let site = await tx.site.findFirst({ where: { tenantId, legalEntityId: entity.id, name: DEMO.site, deletedAt: null } });
      if (!site) {
        site = await tx.site.create({ data: { tenantId, legalEntityId: entity.id, name: DEMO.site, address: DEMO.address, timezone: DEMO.timezone } });
        await writeAudit(tx, { tenantId, actorType: 'SYSTEM', action: 'site.created', entityType: 'Site', entityId: site.id, after: { id: site.id, name: site.name, legalEntityId: site.legalEntityId, address: site.address, timezone: site.timezone }, meta: { requestId: 'local-demo-org-seed' } });
      }

      let department = await tx.department.findFirst({ where: { tenantId, parentId: null, name: DEMO.department, deletedAt: null } });
      if (!department) {
        department = await tx.department.create({ data: { tenantId, name: DEMO.department } });
        await writeAudit(tx, { tenantId, actorType: 'SYSTEM', action: 'department.created', entityType: 'Department', entityId: department.id, after: { id: department.id, name: department.name, parentId: null }, meta: { requestId: 'local-demo-org-seed' } });
      }

      let team = await tx.team.findFirst({ where: { tenantId, departmentId: department.id, name: DEMO.team, deletedAt: null } });
      if (!team) {
        team = await tx.team.create({ data: { tenantId, departmentId: department.id, name: DEMO.team } });
        await writeAudit(tx, { tenantId, actorType: 'SYSTEM', action: 'team.created', entityType: 'Team', entityId: team.id, after: { id: team.id, name: team.name, departmentId: team.departmentId, managerId: null }, meta: { requestId: 'local-demo-org-seed' } });
      }
      return { entity: entity.name, site: site.name, department: department.name, team: team.name };
    });

    console.log(`Demo organization data is ready in tenant ${values.tenant}:`);
    console.log(`- Legal entity: ${result.entity}`);
    console.log(`- Site: ${result.site}`);
    console.log(`- Department: ${result.department}`);
    console.log(`- Team: ${result.team}`);
    return 0;
  } finally {
    await client.$disconnect();
  }
}

process.exitCode = await main();
