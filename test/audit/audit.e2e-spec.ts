import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getQueueToken } from '@nestjs/bullmq';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { REPORT_STORAGE, type ExportStorage } from '../../src/reports/export-storage.js';
import { AUDIT_EXPORTS_QUEUE, type AuditExportJob, AuditExportProcessor, AuditExportScheduler, AuditExportWorker } from '../../src/audit/audit-export.processor.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { createCustomRole, seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiGet, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

const BASE = '/audit-logs';

class RecordingAuditStorage implements ExportStorage {
  readonly available = true;
  readonly uploads: { key: string; bytes: Buffer; contentType: string }[] = [];
  readonly views: string[] = [];
  upload(key: string, bytes: Buffer, contentType: string): Promise<void> { this.uploads.push({ key, bytes, contentType }); return Promise.resolve(); }
  presignView(key: string): Promise<string> { this.views.push(key); return Promise.resolve(`https://storage.test/${key}?expires=900`); }
}

class RecordingQueue {
  readonly jobs: AuditExportJob[] = [];
  add(_name: string, data: AuditExportJob) { this.jobs.push(data); return Promise.resolve(); }
}

describe('Audit log and exports', { timeout: 90_000 }, () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let storage: RecordingAuditStorage;
  let admin: { id: string; cookie: string };
  let noPermission: { cookie: string };
  let scoped: { cookie: string };
  let otherTenant: Awaited<ReturnType<typeof seedTenant>>;
  let otherAdmin: { cookie: string };
  let queue: RecordingQueue;

  beforeAll(async () => {
    storage = new RecordingAuditStorage();
    queue = new RecordingQueue();
    t = await createTestApp({ overrides: [
      { token: REPORT_STORAGE, value: storage },
      { token: getQueueToken(AUDIT_EXPORTS_QUEUE), value: queue },
      { token: AuditExportProcessor, value: { process: () => Promise.resolve() } },
      { token: AuditExportScheduler, value: { onApplicationBootstrap: () => Promise.resolve() } },
    ] });
    owner = ownerClient();
    tenant = await seedTenant(owner);
    const a = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    admin = { id: a.user.id, cookie: a.cookie };
    const none = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    noPermission = { cookie: none.cookie };
    const scopedRole = await createCustomRole(owner, tenant.id, ['audit:read']);
    const s = await seedSignedInUser(owner, t.server, tenant, { roleId: scopedRole }, 'SELF');
    scoped = { cookie: s.cookie };
    otherTenant = await seedTenant(owner);
    const b = await seedSignedInUser(owner, t.server, otherTenant, 'TENANT_ADMIN');
    otherAdmin = { cookie: b.cookie };
    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.auditLog.createMany({ data: [
        { tenantId: tenant.id, actorType: 'USER', actorId: admin.id, action: 'audit.test_one', entityType: 'Probe', entityId: 'one', after: { v: 1 }, createdAt: new Date('2026-12-08T10:00:00Z') },
        { tenantId: tenant.id, actorType: 'USER', actorId: admin.id, action: 'audit.test_two', entityType: 'Probe', entityId: 'two', after: { v: 2 }, createdAt: new Date('2026-12-09T23:59:59Z') },
      ] });
    });
  });

  afterAll(async () => { await Promise.all([t.close(), owner.$disconnect()]); });

  it('requires audit:read and tenant-wide scope and returns private, paginated rows', async () => {
    await apiGet(t.server, BASE).set('Cookie', noPermission.cookie).expect(403);
    await apiGet(t.server, BASE).set('Cookie', scoped.cookie).expect(403);
    const response = await apiGet(t.server, `${BASE}?limit=1&entityType=Probe`).set('Cookie', admin.cookie).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(bodyOf<{ items: { id: string; action: string }[]; nextCursor: string }>(response)).toMatchObject({ items: [{ action: 'audit.test_two' }] });
    const page = bodyOf<{ nextCursor: string }>(response);
    const next = await apiGet(t.server, `${BASE}?limit=1&entityType=Probe&cursor=${encodeURIComponent(page.nextCursor)}`).set('Cookie', admin.cookie).expect(200);
    expect(bodyOf<{ items: { action: string }[]; nextCursor: string | null }>(next)).toMatchObject({ items: [{ action: 'audit.test_one' }], nextCursor: null });
    await apiGet(t.server, `${BASE}?action=audit.test_one`).set('Cookie', admin.cookie).expect(200).expect((response) => expect(bodyOf<{ items: unknown[] }>(response).items).toHaveLength(1));
    const otherTenantResponse = await apiGet(t.server, BASE).set('Cookie', otherAdmin.cookie).expect(200);
    expect(bodyOf<{ items: { action: string }[] }>(otherTenantResponse).items).not.toEqual(expect.arrayContaining([expect.objectContaining({ action: 'audit.test_one' })]));
  });

  it('creates a tenant export, audits the request, and restricts status to its requester', async () => {
    const created = bodyOf<{ id: string; status: string }>(await apiPost(t.server, `${BASE}/exports`).set('Cookie', admin.cookie).send({ action: 'audit.test_one' }).expect(201));
    expect(created.status).toBe('QUEUED');
    expect(queue.jobs).toContainEqual({ tenantId: tenant.id, exportId: created.id });
    const saved = await runInTenant(owner, tenant.id, (tx) => tx.auditExport.findUniqueOrThrow({ where: { id: created.id } }));
    expect(saved.filters).toEqual({ action: 'audit.test_one' });
    expect(await runInTenant(owner, tenant.id, (tx) => tx.auditLog.count({ where: { action: 'audit.export_requested', entityId: created.id } }))).toBe(1);
    await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', noPermission.cookie).expect(403);
    await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', otherAdmin.cookie).expect(404);
    await t.app.get(AuditExportWorker).process({ tenantId: tenant.id, exportId: created.id });
    const ready = await runInTenant(owner, tenant.id, (tx) => tx.auditExport.findUniqueOrThrow({ where: { id: created.id } }));
    expect(ready.status).toBe('READY');
    expect(storage.uploads.at(-1)?.key).toBe(`audit-exports/${tenant.id}/${created.id}.csv`);
    expect(storage.uploads.at(-1)?.bytes.toString('utf8')).toContain('audit.test_one');
    const status = bodyOf<{ status: string; url: string }>(await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', admin.cookie).expect(200));
    expect(status.status).toBe('READY');
    expect(status.url).toContain('expires=900');
    const response = await apiGet(t.server, `${BASE}/exports/${created.id}`).set('Cookie', admin.cookie).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
  });
});
