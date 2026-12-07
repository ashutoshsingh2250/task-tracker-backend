import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { localDate, zonedInstant } from '../../src/common/timezone.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, problemType } from '../support/org-fixtures.js';
import { placeUser, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

/** The default geofence centre (createGeofenceViaApi), radius 100 m. */
const GATE = { lat: 18.5204, lng: 73.8567 };

interface SyncItemResult {
  idempotencyKey: string;
  replayed: boolean;
  punch?: {
    id: string;
    type: 'IN' | 'OUT';
    status: 'ACCEPTED' | 'FLAGGED' | 'REJECTED';
    flags: string[];
    workDate: string | null;
  };
  day?: unknown;
  error?: { type: string; title: string; status: number };
}

describe('Offline punch sync', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminEmail: string;
  let site: string;

  async function employee(withConsent: boolean, siteId: string | null = site) {
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
    await placeUser(owner, tenant.id, signedIn.user.id, { siteId });
    if (withConsent) {
      await runInTenant(owner, tenant.id, (tx) =>
        tx.user.update({ where: { id: signedIn.user.id }, data: { consentAt: new Date(), consentVersion: '2026-12-01' } }),
      );
    }
    return signedIn;
  }

  /** A queued item: the POST /punch body without clientTime, plus capturedAt and the device evidence. */
  function item(type: 'IN' | 'OUT', capturedAt: string, key: string, seq: number): Record<string, unknown> {
    return {
      idempotencyKey: key,
      punch: { type, ...GATE, accuracyM: 10 },
      capturedAt,
      device: { deviceId: 'pwa-3f9c2a', sequence: seq, signature: 'c2ln' },
    };
  }

  const sync = (cookie: string, items: Record<string, unknown>[]) =>
    apiPost(t.server, '/attendance/punches/sync').set('Cookie', cookie).send({ items });

  const punchesOf = (userId: string) =>
    runInTenant(owner, tenant.id, (tx) => tx.punch.findMany({ where: { userId }, orderBy: { serverTime: 'asc' } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    admin = signedIn.cookie;
    site = await createUnit(t.server, admin, 'sites', {});
    await createGeofenceViaApi(t.server, admin, site);
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  it('syncs a batch oldest first, flags every synced punch, and stores them in the caller tenant', async () => {
    const { user, cookie } = await employee(true);
    await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60 });
    // Anchor the clock at midday so a queued capture an hour earlier lands on the same work date.
    const noon = zonedInstant(localDate(t.clock.now(), 'Asia/Kolkata'), 12 * 60, 'Asia/Kolkata');
    t.clock.advance(noon.getTime() - t.clock.now().getTime());
    const now = t.clock.now();
    const inKey = randomUUID();
    const outKey = randomUUID();
    const inAt = new Date(now.getTime() - 60 * 60_000).toISOString();
    const outAt = new Date(now.getTime() - 30 * 60_000).toISOString();
    // Send the newer item first; the endpoint must run them in capture order (IN, then OUT).
    const response = await sync(cookie, [item('OUT', outAt, outKey, 2), item('IN', inAt, inKey, 1)]).expect(200);
    const results = bodyOf<{ results: SyncItemResult[] }>(response).results;

    expect(results).toHaveLength(2);
    expect(results.map((r) => r.idempotencyKey)).toEqual([inKey, outKey]);
    for (const r of results) {
      expect(r.replayed).toBe(false);
      expect(r.error).toBeUndefined();
      expect(r.punch).toMatchObject({ status: 'FLAGGED', workDate: localDate(now, 'Asia/Kolkata') });
      expect(r.punch!.flags).toContain('OFFLINE_SYNC');
      expect(r.punch!.flags).not.toContain('CLOCK_SKEW');
    }
    expect(results[0].punch!.type).toBe('IN');
    expect(results[1].punch!.type).toBe('OUT');
    const rows = await punchesOf(user.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.tenantId === tenant.id && row.flags.includes('OFFLINE_SYNC'))).toBe(true);
  });

  it('replays an already-synced punch by its idempotency key', async () => {
    const { user, cookie } = await employee(true);
    const now = t.clock.now();
    const key = randomUUID();
    const first = bodyOf<{ results: SyncItemResult[] }>(await sync(cookie, [item('IN', now.toISOString(), key, 1)]).expect(200)).results[0];
    expect(first.replayed).toBe(false);
    t.clock.advance(5 * 60_000);
    const second = bodyOf<{ results: SyncItemResult[] }>(await sync(cookie, [item('OUT', now.toISOString(), key, 1)]).expect(200)).results[0];
    expect(second.replayed).toBe(true);
    expect(second.punch!.id).toBe(first.punch!.id);
    expect(await punchesOf(user.id)).toHaveLength(1);
  });

  it('refuses an item older than the maximum age with a per-item Problem Details', async () => {
    const { cookie } = await employee(true);
    const now = t.clock.now();
    const freshKey = randomUUID();
    const staleKey = randomUUID();
    const response = await sync(
      cookie,
      [item('IN', new Date(now.getTime() - 8 * 24 * 3600_000).toISOString(), staleKey, 1), item('IN', now.toISOString(), freshKey, 2)],
    ).expect(200);
    const results = bodyOf<{ results: SyncItemResult[] }>(response).results;
    const stale = results.find((r) => r.idempotencyKey === staleKey)!;
    expect(stale.error).toMatchObject({ status: 422, type: problemType('offline-sync-item-too-old') });
    expect(stale.punch).toBeUndefined();
    const fresh = results.find((r) => r.idempotencyKey === freshKey)!;
    expect(fresh.error).toBeUndefined();
    expect(fresh.punch!.status).toBe('FLAGGED');
  });

  it('records a consent-required refusal per item, not for the whole batch', async () => {
    const { cookie } = await employee(false);
    const now = t.clock.now();
    const response = await sync(cookie, [item('IN', now.toISOString(), randomUUID(), 1)]).expect(200);
    const [result] = bodyOf<{ results: SyncItemResult[] }>(response).results;
    expect(result.replayed).toBe(false);
    expect(result.punch).toBeUndefined();
    expect(result.error).toMatchObject({ status: 403, type: problemType('consent-required') });
  });

  it('refuses an empty batch and rejects unknown fields', async () => {
    const { cookie } = await employee(true);
    expect(problemOf(await sync(cookie, []).expect(400)).errors?.map((e) => e.field)).toEqual(['items']);
    const response = await sync(cookie, [{ ...item('IN', t.clock.now().toISOString(), randomUUID(), 1), surprise: true }]).expect(400);
    expect(problemOf(response).errors?.map((e) => e.field)).toEqual(['items.0.surprise']);
  });

  it('records the device evidence in the audit, without coordinates', async () => {
    const { user, cookie } = await employee(true);
    const now = t.clock.now();
    const key = randomUUID();
    const result = bodyOf<{ results: SyncItemResult[] }>(await sync(cookie, [item('IN', now.toISOString(), key, 7)]).expect(200)).results[0];
    const audits = await auditActions(owner, tenant.id, result.punch!.id);
    expect(audits).toHaveLength(1);
    const after = audits[0].after as { device: { deviceId: string; sequence: number; signature: string } };
    expect(after.device).toMatchObject({ deviceId: 'pwa-3f9c2a', sequence: 7, signature: 'c2ln' });
    expect(JSON.stringify(audits[0].after)).not.toContain(String(GATE.lat));
  });
});