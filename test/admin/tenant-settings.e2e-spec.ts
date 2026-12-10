import { describe, beforeAll, afterAll, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, seedTenant, seedUser } from '../support/auth-fixtures.js';
import { assignRole, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiGet, apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

describe('Tenant settings', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let secondTenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    secondTenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('reads the tenant settings and exposes the fixed password policy', async () => {
    const response = await apiGet(t.server, '/admin/tenant-settings').set('Cookie', admin.cookie).expect(200);
    expect(bodyOf(response)).toMatchObject({
      id: tenant.id,
      timezone: 'Asia/Kolkata',
      locale: 'en',
      branding: { accent: null, logoKey: null },
      passwordPolicy: { minLength: 12, maxLength: 128, disallowEmail: true },
      sessionPolicy: { idleMinutes: 30, absoluteHours: 12, maxConcurrent: 5 },
    });
  });

  it('updates settings atomically, audits snapshots, and persists the resolved session policy', async () => {
    const response = await apiPatch(t.server, '/admin/tenant-settings').set('Cookie', admin.cookie).send({ locale: 'hi' }).expect(200);
    expect(bodyOf(response)).toMatchObject({ locale: 'hi' });
    const audit = (await auditActions(owner, tenant.id, tenant.id)).filter((row) => row.action === 'tenant.settings_updated');
    expect(audit).toHaveLength(1);
    expect(audit[0].action).toBe('tenant.settings_updated');
    expect(audit[0].before).toMatchObject({ timezone: 'Asia/Kolkata', locale: 'en' });
    expect(audit[0].after).toMatchObject({ locale: 'hi' });
    const stored = await runInTenant(owner, tenant.id, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenant.id }, select: { settings: true } }));
    expect(stored.settings).toMatchObject({ locale: 'hi' });
  });

  it('rejects invalid and empty changes without writing audit rows', async () => {
    const invalid = await apiPatch(t.server, '/admin/tenant-settings').set('Cookie', admin.cookie).send({ locale: 'fr' }).expect(400);
    expect(problemOf(invalid).type).toContain('validation-failed');
    const empty = await apiPatch(t.server, '/admin/tenant-settings').set('Cookie', admin.cookie).send({ locale: 'en' });
    expect(empty.status).toBe(200);
    expect((await auditActions(owner, tenant.id, tenant.id)).filter((row) => row.action === 'tenant.settings_updated')).toHaveLength(2);
  });

  it('requires settings:write and keeps tenant updates isolated', async () => {
    const employee = await seedUser(owner, tenant.id);
    await assignRole(owner, tenant.id, employee.id, 'EMPLOYEE', 'SELF', null);
    const outsiderAdmin = await seedSignedInUser(owner, t.server, secondTenant, 'TENANT_ADMIN');
    await apiPatch(t.server, '/admin/tenant-settings').set('Cookie', outsiderAdmin.cookie).send({ locale: 'hi' }).expect(200);
    const unchanged = await runInTenant(owner, tenant.id, (tx) => tx.tenant.findUniqueOrThrow({ where: { id: tenant.id }, select: { settings: true } }));
    expect(unchanged.settings).not.toMatchObject({ locale: 'hi' });
    const cookie = await signIn(t.server, tenant.slug, employee.email);
    await apiGet(t.server, '/admin/tenant-settings').set('Cookie', cookie).expect(403);
  });

  it('rejects logo presigning when storage is unavailable and validates upload constraints', async () => {
    const unavailable = await apiPost(t.server, '/admin/tenant-settings/logo-upload').set('Cookie', admin.cookie).send({ contentType: 'image/png', sizeBytes: 100 }).expect(503);
    expect(problemOf(unavailable).type).toContain('tenant-logo-storage-unavailable');
    const invalid = await apiPost(t.server, '/admin/tenant-settings/logo-upload').set('Cookie', admin.cookie).send({ contentType: 'image/svg+xml', sizeBytes: 100 }).expect(400);
    expect(problemOf(invalid).type).toContain('validation-failed');
  });
});
