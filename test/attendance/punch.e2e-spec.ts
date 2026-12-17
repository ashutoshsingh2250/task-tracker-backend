import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AttendanceDayService } from '../../src/attendance/attendance-day.service.js';
import { addDays, localDate, zonedInstant } from '../../src/common/timezone.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { ownerClient } from '../database/helpers.js';
import { createGeofenceViaApi, createShiftViaApi, daysFromToday } from '../support/attendance-fixtures.js';
import { auditActions, seedTenant } from '../support/auth-fixtures.js';
import { createUnit, problemType } from '../support/org-fixtures.js';
import { assignRole, placeUser, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiPatch, apiPost, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';

interface PunchBody {
  punch: {
    id: string;
    type: 'IN' | 'OUT';
    serverTime: string;
    status: 'ACCEPTED' | 'FLAGGED' | 'REJECTED';
    flags: string[];
    rejectionReason: string | null;
    geofenceId: string | null;
    withinGeofence: boolean;
    distanceM: number | null;
    siteId: string | null;
    workDate: string | null;
    selfieKey: string | null;
  };
  day: {
    workDate: string;
    status: string;
    firstIn: string | null;
    lastOut: string | null;
    workedMinutes: number;
    breakMinutes: number;
    overtimeMinutes: number;
    shift: { shiftId: string; startTime: string; endTime: string; breakMinutes: number } | null;
  };
  punchSession: { open: boolean; startedAt: string | null };
  replayed: boolean;
}

/** The default geofence centre (createGeofenceViaApi), radius 100 m. */
const GATE = { lat: 18.5204, lng: 73.8567 };
/** About 1.1 km north of the gate. */
const OUTSIDE = { lat: 18.5304, lng: 73.8567 };
/** About 120 km from the gate. */
const FAR_AWAY = { lat: 19.076, lng: 72.8777 };
const MINUTE = 60_000;

describe('Punch', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: string;
  let adminEmail: string;
  let site: string;
  let gate: string;

  /** An employee placed at the site, with consent recorded, signed in. */
  async function employee(siteId: string | null = site, role: 'EMPLOYEE' | 'MANAGER' = 'EMPLOYEE', forTenant = tenant) {
    const signedIn = await seedSignedInUser(owner, t.server, forTenant, role);
    await placeUser(owner, forTenant.id, signedIn.user.id, { siteId });
    await runInTenant(owner, forTenant.id, (tx) =>
      tx.user.update({ where: { id: signedIn.user.id }, data: { consentAt: new Date(), consentVersion: '2026-12-01' } }),
    );
    return signedIn;
  }

  function punch(cookie: string, body: Record<string, unknown> = {}, key: string | null = randomUUID()) {
    const request = apiPost(t.server, '/attendance/punch').set('Cookie', cookie);
    if (key) {
      request.set('Idempotency-Key', key);
    }
    return request.send({ type: 'IN', ...GATE, accuracyM: 10, clientTime: t.clock.now().toISOString(), ...body });
  }

  const punchesOf = (userId: string, forTenant = tenant) =>
    runInTenant(owner, forTenant.id, (tx) => tx.punch.findMany({ where: { userId }, orderBy: { serverTime: 'asc' } }));
  const sitePolicy = (siteId: string, body: Record<string, unknown>) =>
    apiPatch(t.server, `/sites/${siteId}/attendance-policy`).set('Cookie', admin).send(body).expect(200);
  const newSite = async (policy?: Record<string, unknown>) => {
    const id = await createUnit(t.server, admin, 'sites', {});
    await createGeofenceViaApi(t.server, admin, id);
    if (policy) {
      await sitePolicy(id, policy);
    }
    return id;
  };

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    // The tests move the clock by hours, as a working day does; sessions must outlast that.
    tenant = await seedTenant(owner, { session: { idleMinutes: 24 * 60, absoluteHours: 30 * 24 } });
    const signedIn = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    adminEmail = signedIn.user.email;
    admin = signedIn.cookie;
    site = await createUnit(t.server, admin, 'sites', {});
    gate = await createGeofenceViaApi(t.server, admin, site);
  });

  beforeEach(async () => {
    admin = await signIn(t.server, tenant.slug, adminEmail);
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  describe('a successful punch', () => {
    it('checks in and out inside the fence, returning the punch and the day, and queues the recompute', async () => {
      // Check in at 09:00 site time, so the check-out 9 hours later is on the same work date whatever time the run starts.
      const now = t.clock.now();
      let nine = zonedInstant(localDate(now, 'Asia/Kolkata'), 9 * 60, 'Asia/Kolkata');
      if (nine <= now) {
        nine = zonedInstant(addDays(localDate(now, 'Asia/Kolkata'), 1), 9 * 60, 'Asia/Kolkata');
      }
      t.clock.advance(nine.getTime() - now.getTime());
      const today = localDate(t.clock.now(), 'Asia/Kolkata');
      const { user, cookie } = await employee();
      const shift = await createShiftViaApi(t.server, admin, { startTime: '09:00', endTime: '18:00', breakMinutes: 60 });
      await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: user.id, shiftId: shift, effectiveFrom: today }).expect(201);

      const checkIn = bodyOf<PunchBody>(await punch(cookie).expect(201));
      expect(checkIn.replayed).toBe(false);
      expect(checkIn.punch).toMatchObject({
        type: 'IN',
        status: 'ACCEPTED',
        flags: [],
        rejectionReason: null,
        geofenceId: gate,
        withinGeofence: true,
        distanceM: 0,
        siteId: site,
        workDate: today,
        selfieKey: null,
      });
      expect(checkIn.punch.serverTime).toBe(t.clock.now().toISOString());
      expect(checkIn.day).toMatchObject({ workDate: today, status: 'INCOMPLETE', firstIn: checkIn.punch.serverTime, lastOut: null });
      expect(checkIn.day.shift).toMatchObject({ shiftId: shift, startTime: '09:00', endTime: '18:00', breakMinutes: 60 });
      expect(checkIn.punchSession).toEqual({ open: true, startedAt: checkIn.punch.serverTime });

      t.clock.advance(9 * 60 * MINUTE);
      const checkOut = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT' }).expect(201));
      expect(checkOut.punch).toMatchObject({ type: 'OUT', status: 'ACCEPTED', workDate: checkIn.punch.workDate });
      expect(checkOut.day).toMatchObject({ status: 'PRESENT', workedMinutes: 480, overtimeMinutes: 0, lastOut: checkOut.punch.serverTime });
      expect(checkOut.punchSession).toEqual({ open: false, startedAt: null });

      expect(t.recompute.jobs.filter((job) => job.userId === user.id)).toEqual([
        { tenantId: tenant.id, userId: user.id, workDate: checkIn.punch.workDate },
        { tenantId: tenant.id, userId: user.id, workDate: checkIn.punch.workDate },
      ]);
      const rows = await punchesOf(user.id);
      expect(rows.map((r) => [r.type, r.source, r.idempotencyKey !== null])).toEqual([
        ['IN', 'WEB', true],
        ['OUT', 'WEB', true],
      ]);
    });

    it('writes the audit entry in the same transaction, without coordinates', async () => {
      const { user, cookie } = await employee();
      const created = bodyOf<PunchBody>(await punch(cookie, { ...OUTSIDE, accuracyM: 600 }).expect(201));
      const audits = await auditActions(owner, tenant.id, created.punch.id);
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        actorId: user.id,
        action: 'punch.created',
        entityType: 'Punch',
        after: { type: 'IN', status: 'FLAGGED', flags: ['LOW_ACCURACY', 'OUTSIDE_GEOFENCE'], withinGeofence: false, selfie: false },
      });
      const after = audits[0].after as { evaluation: { step: string; outcome: string }[] };
      expect(after.evaluation.map((s) => [s.step, s.outcome])).toEqual([
        ['accuracy', 'flag'],
        ['outside-fence-policy', 'flag'],
      ]);
      const text = JSON.stringify({ before: audits[0].before, after: audits[0].after });
      expect(text).not.toContain(String(OUTSIDE.lat));
      expect(text).not.toMatch(/"(lat|lng|position)"/);
    });

    it('takes the policy from the tenant when the user has no site', async () => {
      const { cookie } = await employee(null);
      const body = bodyOf<PunchBody>(await punch(cookie).expect(201));
      expect(body.punch).toMatchObject({ status: 'FLAGGED', flags: ['OUTSIDE_GEOFENCE'], geofenceId: null, siteId: null, distanceM: null });
    });
  });

  it('notifies only approvers whose attendance scope covers the flagged punch subject', async () => {
    const person = await employee();
    const manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
    await placeUser(owner, tenant.id, person.user.id, { siteId: site, managerId: manager.user.id });
    const otherManager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
    const flagged = bodyOf<PunchBody>(await punch(person.cookie, { ...OUTSIDE, accuracyM: 600 }).expect(201));
    const rows = await runInTenant(owner, tenant.id, (tx) => tx.notification.findMany({ where: { type: 'attendance_flagged', payload: { path: ['punchId'], equals: flagged.punch.id } } }));
    expect(rows.map((row) => [row.userId, row.channel])).toEqual(expect.arrayContaining([[manager.user.id, 'EMAIL'], [manager.user.id, 'IN_APP']]));
    expect(rows.some((row) => row.userId === otherManager.user.id)).toBe(false);
    expect(rows.some((row) => row.userId === person.user.id)).toBe(false);
    expect(rows.every((row) => row.payload && typeof row.payload === 'object' && (row.payload as Record<string, unknown>).workDate === flagged.punch.workDate)).toBe(true);
  });

  describe('outside-fence policy', () => {
    it('BLOCK stores the punch as REJECTED, returns 201 with the reason, does not count it, and queues nothing', async () => {
      const blocked = await newSite({ outsideFencePolicy: 'BLOCK' });
      const { user, cookie } = await employee(blocked);
      const key = randomUUID();
      const rejected = bodyOf<PunchBody>(await punch(cookie, OUTSIDE, key).expect(201));
      expect(rejected.punch).toMatchObject({ status: 'REJECTED', flags: ['OUTSIDE_GEOFENCE'], rejectionReason: 'OUTSIDE_GEOFENCE', withinGeofence: false });
      expect(rejected.punch.distanceM).toBeGreaterThan(1000);
      expect(rejected.day).toMatchObject({ status: 'ABSENT', firstIn: null });
      expect(t.recompute.jobs.some((job) => job.userId === user.id)).toBe(false);
      expect((await auditActions(owner, tenant.id, rejected.punch.id)).map((a) => a.action)).toEqual(['punch.created']);

      const retried = await punch(cookie, OUTSIDE, key).expect(200);
      expect(bodyOf<PunchBody>(retried).punch.id).toBe(rejected.punch.id);

      // Not a check-in: no open session to check out of, and a new check-in inside the fence is accepted.
      // Nor a position fix: 1.1 km in no time from the rejected punch is not impossible travel.
      await punch(cookie, { type: 'OUT' }).expect(409);
      const accepted = bodyOf<PunchBody>(await punch(cookie).expect(201));
      expect(accepted.punch).toMatchObject({ status: 'ACCEPTED', flags: [] });
      expect((await punchesOf(user.id)).map((p) => p.status)).toEqual(['REJECTED', 'ACCEPTED']);
    });

    it('BLOCK with no active geofence rejects with NO_ACTIVE_GEOFENCE', async () => {
      const bare = await createUnit(t.server, admin, 'sites', {});
      await sitePolicy(bare, { outsideFencePolicy: 'BLOCK' });
      const { cookie } = await employee(bare);
      const body = bodyOf<PunchBody>(await punch(cookie).expect(201));
      expect(body.punch).toMatchObject({ status: 'REJECTED', rejectionReason: 'NO_ACTIVE_GEOFENCE', geofenceId: null });
    });

    it('FLAG saves the punch as FLAGGED with OUTSIDE_GEOFENCE', async () => {
      const flagging = await newSite({ outsideFencePolicy: 'FLAG' });
      const { cookie } = await employee(flagging);
      const body = bodyOf<PunchBody>(await punch(cookie, OUTSIDE).expect(201));
      expect(body.punch).toMatchObject({ status: 'FLAGGED', flags: ['OUTSIDE_GEOFENCE'], rejectionReason: null, withinGeofence: false });
      expect(body.day.status).toBe('INCOMPLETE');
    });

    it('ALLOW accepts the punch outside the fence, recording the distance', async () => {
      const allowing = await newSite({ outsideFencePolicy: 'ALLOW' });
      const { cookie } = await employee(allowing);
      const body = bodyOf<PunchBody>(await punch(cookie, OUTSIDE).expect(201));
      expect(body.punch).toMatchObject({ status: 'ACCEPTED', flags: [], withinGeofence: false });
      expect(body.punch.distanceM).toBeGreaterThan(1000);
    });
  });

  describe('duplicates and idempotency', () => {
    it('returns the earlier punch for a same-type punch within the window, and refuses it after', async () => {
      const { user, cookie } = await employee();
      const first = bodyOf<PunchBody>(await punch(cookie).expect(201));
      t.clock.advance(60_000);
      const repeat = await punch(cookie).expect(200);
      expect(repeat.headers['idempotent-replayed']).toBe('true');
      expect(bodyOf<PunchBody>(repeat)).toMatchObject({ replayed: true, punch: { id: first.punch.id } });
      t.clock.advance(1_000);
      expect(problemOf(await punch(cookie).expect(409)).type).toBe(problemType('already-checked-in'));
      expect(await punchesOf(user.id)).toHaveLength(1);
    });

    it('does not treat a punch rejected by BLOCK as the earlier punch: a retry with a new key inside the window is processed normally', async () => {
      const blocked = await newSite({ outsideFencePolicy: 'BLOCK' });
      const { user, cookie } = await employee(blocked);
      const rejected = bodyOf<PunchBody>(await punch(cookie, OUTSIDE).expect(201));
      expect(rejected.punch.status).toBe('REJECTED');

      t.clock.advance(30_000);
      const retry = await punch(cookie, GATE).expect(201);
      expect(retry.headers['idempotent-replayed']).toBeUndefined();
      const body = bodyOf<PunchBody>(retry);
      expect(body.replayed).toBe(false);
      expect(body.punch).toMatchObject({ type: 'IN', status: 'ACCEPTED', flags: [], withinGeofence: true });
      expect(body.punch.id).not.toBe(rejected.punch.id);
      expect(body.day).toMatchObject({ status: 'INCOMPLETE', firstIn: body.punch.serverTime });
      expect(t.recompute.jobs.filter((job) => job.userId === user.id)).toEqual([{ tenantId: tenant.id, userId: user.id, workDate: body.punch.workDate }]);
      expect((await punchesOf(user.id)).map((p) => p.status)).toEqual(['REJECTED', 'ACCEPTED']);
    });

    it('replays a punch by its key, from the header or the body, whatever the new payload says', async () => {
      const { user, cookie } = await employee();
      const key = randomUUID();
      const first = bodyOf<PunchBody>(await punch(cookie, {}, key).expect(201));
      t.clock.advance(10 * MINUTE);
      const byHeader = await punch(cookie, { type: 'OUT', ...FAR_AWAY }, key.toUpperCase()).expect(200);
      expect(bodyOf<PunchBody>(byHeader).punch).toEqual(first.punch);
      const byBody = await punch(cookie, { idempotencyKey: key }, null).expect(200);
      expect(bodyOf<PunchBody>(byBody).punch.id).toBe(first.punch.id);
      expect(await punchesOf(user.id)).toHaveLength(1);
      expect(t.recompute.jobs.filter((job) => job.userId === user.id)).toHaveLength(1);
      expect((await auditActions(owner, tenant.id, first.punch.id)).length).toBe(1);
    });

    it('needs one key, a UUID, matching when sent twice', async () => {
      const { user, cookie } = await employee();
      expect(problemOf(await punch(cookie, {}, null).expect(400)).errors?.map((e) => e.field)).toEqual(['idempotencyKey']);
      expect(problemOf(await punch(cookie, {}, 'not-a-uuid').expect(400)).errors?.map((e) => e.field)).toEqual(['Idempotency-Key']);
      await punch(cookie, { idempotencyKey: randomUUID() }, randomUUID()).expect(400);
      expect(await punchesOf(user.id)).toHaveLength(0);
    });
  });

  describe('state', () => {
    it('refuses a check-out with no open session, saving nothing', async () => {
      const { user, cookie } = await employee();
      expect(problemOf(await punch(cookie, { type: 'OUT' }).expect(409)).type).toBe(problemType('not-checked-in'));
      expect(await punchesOf(user.id)).toHaveLength(0);
    });

    it('keeps a check-in open until its day closes, then allows a new one and leaves the old day INCOMPLETE', async () => {
      const { user, cookie } = await employee();
      const first = bodyOf<PunchBody>(await punch(cookie).expect(201));
      // No shift: the day closes at the next local midnight at the site (Asia/Kolkata).
      const closesAt = zonedInstant(addDays(first.punch.workDate!, 1), 0, 'Asia/Kolkata');
      t.clock.advance(closesAt.getTime() - t.clock.now().getTime() - MINUTE);
      expect(problemOf(await punch(cookie).expect(409)).type).toBe(problemType('already-checked-in'));
      t.clock.advance(MINUTE);
      const second = bodyOf<PunchBody>(await punch(cookie).expect(201));
      expect(second.punch.workDate).toBe(addDays(first.punch.workDate!, 1));

      await t.app.get(AttendanceDayService).recompute({ tenantId: tenant.id, userId: user.id, workDate: first.punch.workDate! });
      const day = await runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findFirstOrThrow({ where: { userId: user.id } }));
      expect(day).toMatchObject({ status: 'INCOMPLETE', workedMinutes: 0, lastOut: null, punchCount: 1 });
    });

    it('refuses a punch until the user has consented to location capture', async () => {
      const { user, cookie } = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE');
      await placeUser(owner, tenant.id, user.id, { siteId: site });
      expect(problemOf(await punch(cookie).expect(403)).type).toBe(problemType('consent-required'));
      expect(await punchesOf(user.id)).toHaveLength(0);
    });
  });

  describe('flags', () => {
    it('flags a device clock beyond the skew limit, and passes one at the limit', async () => {
      const { cookie } = await employee();
      const skewed = bodyOf<PunchBody>(await punch(cookie, { clientTime: new Date(t.clock.now().getTime() - 5 * MINUTE - 1_000).toISOString() }).expect(201));
      expect(skewed.punch).toMatchObject({ status: 'FLAGGED', flags: ['CLOCK_SKEW'] });
      t.clock.advance(MINUTE);
      const atLimit = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT', clientTime: new Date(t.clock.now().getTime() + 5 * MINUTE).toISOString() }).expect(201));
      expect(atLimit.punch.flags).toEqual([]);
    });

    it('flags impossible travel from the previous punch', async () => {
      const allowing = await newSite({ outsideFencePolicy: 'ALLOW' });
      const { cookie } = await employee(allowing);
      await punch(cookie).expect(201);
      t.clock.advance(10 * MINUTE);
      const far = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT', ...FAR_AWAY }).expect(201));
      expect(far.punch).toMatchObject({ status: 'FLAGGED', flags: ['IMPOSSIBLE_TRAVEL'] });
      t.clock.advance(4 * 60 * MINUTE);
      const plausible = bodyOf<PunchBody>(await punch(cookie, GATE).expect(201));
      expect(plausible.punch.flags).toEqual([]);
    });

    it('measures travel from the last counted punch, skipping a rejected one in between', async () => {
      const blocked = await newSite({ outsideFencePolicy: 'BLOCK' });
      const { cookie } = await employee(blocked);
      await punch(cookie).expect(201);
      t.clock.advance(MINUTE);
      // Rejected: about 120 km away. Travel is still measured from the accepted check-in at the gate.
      const rejected = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT', ...FAR_AWAY }).expect(201));
      expect(rejected.punch).toMatchObject({ status: 'REJECTED', flags: ['OUTSIDE_GEOFENCE', 'IMPOSSIBLE_TRAVEL'] });
      t.clock.advance(MINUTE);
      const back = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT' }).expect(201));
      expect(back.punch).toMatchObject({ status: 'ACCEPTED', flags: [] });
    });

    it('flags the fifth punch in a row at identical coordinates', async () => {
      const { cookie } = await employee();
      const statuses: string[][] = [];
      for (const type of ['IN', 'OUT', 'IN', 'OUT', 'IN']) {
        t.clock.advance(2 * MINUTE);
        statuses.push(bodyOf<PunchBody>(await punch(cookie, { type }).expect(201)).punch.flags);
      }
      expect(statuses).toEqual([[], [], [], [], ['STATIC_LOCATION']]);
      t.clock.advance(2 * MINUTE);
      const moved = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT', lat: GATE.lat + 0.000001 }).expect(201));
      expect(moved.punch.flags).toEqual([]);
    });
  });

  describe('selfie', () => {
    it('refuses a punch without a selfie when the policy requires one, and accepts the uploaded one', async () => {
      const strict = await newSite({ selfieRequired: true });
      const { user, cookie } = await employee(strict);
      expect(problemOf(await punch(cookie).expect(422)).type).toBe(problemType('selfie-required'));
      expect(await punchesOf(user.id)).toHaveLength(0);

      const upload = bodyOf<{ key: string; uploadUrl: string; method: string; headers: Record<string, string>; maxBytes: number; expiresAt: string }>(
        await apiPost(t.server, '/attendance/selfie-uploads').set('Cookie', cookie).expect(201),
      );
      expect(upload.key).toMatch(new RegExp(`^tenants/${tenant.id}/selfies/${user.id}/[0-9a-f-]{36}\\.jpg$`));
      expect(upload).toMatchObject({ method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, maxBytes: 2 * 1024 * 1024 });
      expect(new Date(upload.expiresAt).getTime() - t.clock.now().getTime()).toBe(5 * MINUTE);

      expect(problemOf(await punch(cookie, { selfieKey: upload.key }).expect(400)).errors?.map((e) => e.field)).toEqual(['selfieKey']);
      t.selfies.put(upload.key);
      const saved = bodyOf<PunchBody>(await punch(cookie, { selfieKey: upload.key }).expect(201));
      expect(saved.punch.selfieKey).toBe(upload.key);
      expect((await punchesOf(user.id))[0].selfieKey).toBe(upload.key);
      expect((await auditActions(owner, tenant.id, saved.punch.id))[0].after).toMatchObject({ selfie: true });

      t.clock.advance(MINUTE * 2);
      expect(problemOf(await punch(cookie, { type: 'OUT', selfieKey: upload.key }).expect(400)).errors?.map((e) => e.field)).toEqual(['selfieKey']);
    });

    it('rejects a key that is not the caller’s own JPEG upload', async () => {
      const { cookie } = await employee();
      const other = await employee();
      const theirs = bodyOf<{ key: string }>(await apiPost(t.server, '/attendance/selfie-uploads').set('Cookie', other.cookie).expect(201)).key;
      t.selfies.put(theirs);
      await punch(cookie, { selfieKey: theirs }).expect(400);

      const mine = bodyOf<{ key: string }>(await apiPost(t.server, '/attendance/selfie-uploads').set('Cookie', cookie).expect(201)).key;
      t.selfies.put(mine, { size: 3 * 1024 * 1024, contentType: 'image/jpeg' });
      await punch(cookie, { selfieKey: mine }).expect(400);
      t.selfies.put(mine, { size: 1000, contentType: 'image/png' });
      await punch(cookie, { selfieKey: mine }).expect(400);
      await punch(cookie, { selfieKey: '../etc/passwd' }).expect(400);
    });

    it('answers 503 when selfie storage is not available', async () => {
      const { cookie, user } = await employee();
      t.selfies.available = false;
      try {
        expect(problemOf(await apiPost(t.server, '/attendance/selfie-uploads').set('Cookie', cookie).expect(503)).type).toBe(
          problemType('selfie-storage-unavailable'),
        );
        await punch(cookie, { selfieKey: `tenants/${tenant.id}/selfies/${user.id}/${randomUUID()}.jpg` }).expect(503);
        await punch(cookie).expect(201);
      } finally {
        t.selfies.available = true;
      }
    });
  });

  describe('recompute', () => {
    it('saves the punch while the queue is unavailable, and the sweep stores the day with its shift timing', async () => {
      const { user, cookie } = await employee();
      const shift = await createShiftViaApi(t.server, admin, { startTime: '08:00', endTime: '17:00', breakMinutes: 30, overtimeThresholdMinutes: 15 });
      await apiPost(t.server, '/shift-assignments').set('Cookie', admin).send({ userId: user.id, shiftId: shift, effectiveFrom: daysFromToday(0) }).expect(201);
      t.recompute.failure = new Error('Connection is closed.');
      let created: PunchBody;
      try {
        created = bodyOf<PunchBody>(await punch(cookie).expect(201));
      } finally {
        t.recompute.failure = null;
      }
      expect(await punchesOf(user.id)).toHaveLength(1);
      const workDate = created.punch.workDate!;
      const stored = () =>
        runInTenant(owner, tenant.id, (tx) => tx.attendanceDay.findFirst({ where: { userId: user.id, workDate: new Date(`${workDate}T00:00:00Z`) } }));
      expect(await stored()).toBeNull();

      // The assignment left a recompute request, so the sweep stores the day from it or as a stale day.
      const report = await t.app.get(AttendanceDayService).sweepTenant(tenant.id);
      expect(report.requests + report.stale).toBeGreaterThanOrEqual(1);
      const day = await stored();
      expect(day).toMatchObject({
        status: 'INCOMPLETE',
        punchCount: 1,
        shiftId: shift,
        shiftStartMinute: 8 * 60,
        shiftEndMinute: 17 * 60,
        shiftBreakMinutes: 30,
        shiftOvertimeThresholdMinutes: 15,
      });
      expect(day!.workDate.toISOString().slice(0, 10)).toBe(workDate);
      const audits = await auditActions(owner, tenant.id, day!.id);
      expect(audits.map((a) => [a.action, a.actorType])).toEqual([['attendance_day.computed', 'SYSTEM']]);

      // A later shift edit does not change the stored day.
      await apiPatch(t.server, `/shifts/${shift}`).set('Cookie', admin).send({ startTime: '10:00' }).expect(200);
      // 9 h 30 min on site, less the 30 min break, is 540 worked: 30 over the shift's 510, of which 15 is overtime.
      t.clock.advance(9.5 * 60 * MINUTE);
      const out = bodyOf<PunchBody>(await punch(cookie, { type: 'OUT' }).expect(201));
      expect(out.day.shift).toMatchObject({ startTime: '08:00', endTime: '17:00' });
      await t.app.get(AttendanceDayService).recompute({ tenantId: tenant.id, userId: user.id, workDate });
      expect(await stored()).toMatchObject({ status: 'PRESENT', punchCount: 2, shiftStartMinute: 8 * 60, workedMinutes: 540, overtimeMinutes: 15 });
      // Earlier tests in this file leave days in the tenant for the sweep to work through.
    }, 20_000);
  });

  describe('scope', () => {
    it('punches for the session user only: a manager cannot punch for a report', async () => {
      const report = await employee();
      const manager = await employee(site, 'MANAGER');
      await placeUser(owner, tenant.id, report.user.id, { managerId: manager.user.id });

      // The manager role alone does not include attendance:write.
      await punch(manager.cookie).expect(403);
      await punch(manager.cookie, { userId: report.user.id }).expect(403);

      // With it, the body cannot name another user: the session is the only user.
      await assignRole(owner, tenant.id, manager.user.id, 'EMPLOYEE');
      expect(problemOf(await punch(manager.cookie, { userId: report.user.id }).expect(400)).errors?.map((e) => e.field)).toEqual(['userId']);
      const own = bodyOf<PunchBody>(await punch(manager.cookie).expect(201));
      const [row] = await punchesOf(manager.user.id);
      expect(row.id).toBe(own.punch.id);
      expect(await punchesOf(report.user.id)).toHaveLength(0);
    });

    it('keeps tenants apart: keys, punches, and selfie keys of one tenant mean nothing in another', async () => {
      const other = await seedTenant(owner);
      const theirs = await employee(null, 'EMPLOYEE', other);
      const ours = await employee();
      const key = randomUUID();
      const ourPunch = bodyOf<PunchBody>(await punch(ours.cookie, {}, key).expect(201));
      const theirPunch = bodyOf<PunchBody>(await punch(theirs.cookie, {}, key).expect(201));
      expect(theirPunch.punch.id).not.toBe(ourPunch.punch.id);
      expect(theirPunch.punch).toMatchObject({ geofenceId: null, siteId: null });

      expect(await runInTenant(owner, other.id, (tx) => tx.punch.findMany({ where: { id: ourPunch.punch.id } }))).toEqual([]);
      expect(await runInTenant(owner, tenant.id, (tx) => tx.punch.findMany({ where: { id: theirPunch.punch.id } }))).toEqual([]);

      const ourKey = `tenants/${tenant.id}/selfies/${theirs.user.id}/${randomUUID()}.jpg`;
      t.selfies.put(ourKey);
      t.clock.advance(2 * MINUTE);
      await punch(theirs.cookie, { type: 'OUT', selfieKey: ourKey }).expect(400);
      expect(t.recompute.jobs.find((job) => job.userId === theirs.user.id)).toMatchObject({ tenantId: other.id });
    });
  });

  describe('validation', () => {
    it('rejects out-of-range and missing fields', async () => {
      const { user, cookie } = await employee();
      const fields = async (body: Record<string, unknown>) =>
        (problemOf(await punch(cookie, body).expect(400)).errors ?? []).map((e) => e.field).sort();
      expect(await fields({ lat: 90.0001, lng: -180.0001 })).toEqual(['lat', 'lng']);
      expect(await fields({ accuracyM: -1 })).toEqual(['accuracyM']);
      expect(await fields({ clientTime: '2026-12-05T10:00:00' })).toEqual(['clientTime']);
      expect(await fields({ type: 'BREAK' })).toEqual(['type']);
      expect(await fields({ serverTime: new Date().toISOString(), status: 'ACCEPTED' })).toEqual(['serverTime', 'status']);
      expect(await punchesOf(user.id)).toHaveLength(0);
    });
  });
});
