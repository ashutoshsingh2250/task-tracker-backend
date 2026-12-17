import { describe, expect, it } from 'vitest';
import { EARTH_RADIUS_M, haversineMeters, microDegrees } from './haversine.js';
import {
  accuracyStep,
  clockSkewStep,
  duplicateStep,
  evaluatePunch,
  type Fence,
  geofenceStep,
  hasOpenSession,
  idempotencyStep,
  impossibleTravelStep,
  outsideFenceStep,
  type PunchEvaluationInput,
  punchOutcome,
  selfieStep,
  stateStep,
  staticLocationStep,
} from './punch-evaluation.js';

const CENTER = { lat: 18.5204, lng: 73.8567 };
const T0 = new Date('2026-12-05T03:30:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);
const placed = (point: { lat: number; lng: number }, accuracyM = 10) => ({ ...point, accuracyM, serverTime: T0 });

/** A point `metres` due north of CENTER, along a meridian, where the haversine distance is exact. */
const north = (metres: number) => ({ lat: CENTER.lat + (metres / EARTH_RADIUS_M) * (180 / Math.PI), lng: CENTER.lng });

describe('haversineMeters', () => {
  it('is zero for the same point and symmetric', () => {
    expect(haversineMeters(CENTER, CENTER)).toBe(0);
    const other = { lat: 19.076, lng: 72.8777 };
    expect(haversineMeters(CENTER, other)).toBeCloseTo(haversineMeters(other, CENTER), 6);
  });

  it('matches known distances', () => {
    expect(haversineMeters(CENTER, north(100))).toBeCloseTo(100, 6);
    // Pune to Mumbai, about 120 km.
    expect(haversineMeters(CENTER, { lat: 19.076, lng: 72.8777 }) / 1000).toBeCloseTo(120.3, 0);
    // A quarter of the equator.
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 90 })).toBeCloseTo((Math.PI / 2) * EARTH_RADIUS_M, 3);
  });

  it('rounds coordinates to stored micro-degrees', () => {
    expect(microDegrees({ lat: 18.5204004, lng: -73.8567006 })).toEqual({ lat: 18520400, lng: -73856701 });
  });
});

describe('idempotencyStep', () => {
  it('replays a stored punch with the key', () => {
    expect(idempotencyStep({ id: 'p1' })).toMatchObject({ step: 'idempotency', outcome: 'replay', flag: null, punchId: 'p1' });
  });

  it('passes a new key', () => {
    expect(idempotencyStep(null)).toMatchObject({ outcome: 'pass', flag: null });
  });
});

describe('duplicateStep', () => {
  const last = { id: 'p1', type: 'IN' as const, serverTime: T0 };

  it('replays the same type within the window, inclusive of its end', () => {
    expect(duplicateStep('IN', at(0), last, 60)).toMatchObject({ outcome: 'replay', punchId: 'p1' });
    expect(duplicateStep('IN', at(60), last, 60)).toMatchObject({ outcome: 'replay', punchId: 'p1' });
  });

  it('passes just after the window, another type, or no earlier punch', () => {
    expect(duplicateStep('IN', new Date(at(60).getTime() + 1), last, 60).outcome).toBe('pass');
    expect(duplicateStep('OUT', at(10), last, 60).outcome).toBe('pass');
    expect(duplicateStep('IN', at(10), null, 60).outcome).toBe('pass');
  });

  it('uses the configured window', () => {
    expect(duplicateStep('IN', at(30), last, 10).outcome).toBe('pass');
    expect(duplicateStep('IN', at(10), last, 10).outcome).toBe('replay');
  });
});

describe('stateStep and hasOpenSession', () => {
  it('refuses a check-in during an open session, and a check-out without one', () => {
    expect(stateStep('IN', true)).toMatchObject({ outcome: 'refuse', code: 'already-checked-in' });
    expect(stateStep('OUT', false)).toMatchObject({ outcome: 'refuse', code: 'not-checked-in' });
  });

  it('passes a check-in with no session and a check-out of an open one', () => {
    expect(stateStep('IN', false).outcome).toBe('pass');
    expect(stateStep('OUT', true).outcome).toBe('pass');
  });

  it('treats an IN as open until its work date closes', () => {
    const lastIn = { id: 'p1', type: 'IN' as const, serverTime: T0 };
    const closesAt = at(10 * 3600);
    expect(hasOpenSession(lastIn, at(10 * 3600 - 1), closesAt)).toBe(true);
    expect(hasOpenSession(lastIn, closesAt, closesAt)).toBe(false);
    expect(hasOpenSession(lastIn, at(1), null)).toBe(false);
    expect(hasOpenSession({ ...lastIn, type: 'OUT' }, at(1), closesAt)).toBe(false);
    expect(hasOpenSession(null, at(1), closesAt)).toBe(false);
  });
});

describe('selfieStep', () => {
  it('refuses a punch without a selfie only when the policy requires one', () => {
    expect(selfieStep(true, false)).toMatchObject({ outcome: 'refuse', code: 'selfie-required' });
    expect(selfieStep(true, true).outcome).toBe('pass');
    expect(selfieStep(false, false).outcome).toBe('pass');
  });
});

describe('geofenceStep', () => {
  const fence = (id: string, radiusM: number, point = CENTER): Fence => ({ id, radiusM, ...point });

  it('is inside exactly at the edge and outside just beyond it', () => {
    const edge = north(100);
    const exact = haversineMeters(CENTER, edge);
    expect(geofenceStep(edge, [fence('f1', exact)]).withinGeofence).toBe(true);
    expect(geofenceStep(edge, [fence('f1', exact - 1e-6)]).withinGeofence).toBe(false);
    expect(geofenceStep(north(100.5), [fence('f1', 100)]).withinGeofence).toBe(false);
    expect(geofenceStep(north(99.5), [fence('f1', 100)]).withinGeofence).toBe(true);
  });

  it('records the nearest fence, and is inside if any fence contains the point', () => {
    const far = fence('far', 5000, north(3000));
    const near = fence('near', 20, north(50));
    const result = geofenceStep(north(40), [far, near]);
    expect(result).toMatchObject({ geofenceId: 'near', withinGeofence: true, fenceCount: 2 });
    expect(result.distanceM).toBeCloseTo(10, 6);
    expect(result.result).toMatchObject({ step: 'geofence', outcome: 'pass', flag: null });
  });

  it('has no fence and is outside when the site has none', () => {
    expect(geofenceStep(CENTER, [])).toMatchObject({ geofenceId: null, distanceM: null, withinGeofence: false, fenceCount: 0 });
  });
});

describe('accuracyStep', () => {
  it('flags accuracy worse than the threshold; exactly at it passes', () => {
    expect(accuracyStep(100, 100).outcome).toBe('pass');
    expect(accuracyStep(100.1, 100)).toMatchObject({ outcome: 'flag', flag: 'LOW_ACCURACY' });
    expect(accuracyStep(5, 100).outcome).toBe('pass');
  });
});

describe('outsideFenceStep', () => {
  it('passes inside a fence under every policy', () => {
    for (const policy of ['BLOCK', 'FLAG', 'ALLOW'] as const) {
      expect(outsideFenceStep(policy, true, 1).outcome).toBe('pass');
    }
  });

  it('rejects, flags, or allows outside', () => {
    expect(outsideFenceStep('BLOCK', false, 2)).toMatchObject({ outcome: 'reject', flag: 'OUTSIDE_GEOFENCE', rejection: 'OUTSIDE_GEOFENCE' });
    expect(outsideFenceStep('FLAG', false, 2)).toMatchObject({ outcome: 'flag', flag: 'OUTSIDE_GEOFENCE' });
    expect(outsideFenceStep('ALLOW', false, 2)).toMatchObject({ outcome: 'pass', flag: null });
  });

  it('gives its own reason when the site has no active geofence', () => {
    expect(outsideFenceStep('BLOCK', false, 0)).toMatchObject({ outcome: 'reject', rejection: 'NO_ACTIVE_GEOFENCE' });
    expect(outsideFenceStep('FLAG', false, 0)).toMatchObject({ outcome: 'flag', flag: 'OUTSIDE_GEOFENCE' });
  });
});

describe('clockSkewStep', () => {
  it('flags a device clock more than the limit off in either direction; exactly at it passes', () => {
    expect(clockSkewStep(at(300), T0, 5).outcome).toBe('pass');
    expect(clockSkewStep(at(-300), T0, 5).outcome).toBe('pass');
    expect(clockSkewStep(new Date(at(300).getTime() + 1), T0, 5)).toMatchObject({ outcome: 'flag', flag: 'CLOCK_SKEW' });
    expect(clockSkewStep(new Date(at(-300).getTime() - 1), T0, 5)).toMatchObject({ outcome: 'flag', flag: 'CLOCK_SKEW' });
  });
});

describe('impossibleTravelStep', () => {
  const previous = { ...CENTER, serverTime: T0, accuracyM: 0 };

  it('flags speed over the limit; exactly at it passes', () => {
    // 250 km/h for one hour is 250 km.
    const exactly = { ...north(250_000), serverTime: at(3600), accuracyM: 0 };
    expect(impossibleTravelStep(previous, exactly, 250).outcome).toBe('pass');
    const faster = { ...north(250_010), serverTime: at(3600), accuracyM: 0 };
    expect(impossibleTravelStep(previous, faster, 250)).toMatchObject({ outcome: 'flag', flag: 'IMPOSSIBLE_TRAVEL' });
  });

  it('takes both fixes’ accuracy off the distance', () => {
    const jitter = { ...north(150), serverTime: at(1), accuracyM: 80 };
    expect(impossibleTravelStep({ ...previous, accuracyM: 80 }, jitter, 250).outcome).toBe('pass');
    expect(impossibleTravelStep(previous, { ...jitter, accuracyM: 0 }, 250).outcome).toBe('flag');
  });

  it('flags any real distance with no time between the punches, and passes with no earlier punch', () => {
    expect(impossibleTravelStep(previous, { ...north(1000), serverTime: T0, accuracyM: 0 }, 250).outcome).toBe('flag');
    expect(impossibleTravelStep(null, { ...CENTER, serverTime: T0, accuracyM: 10 }, 250).outcome).toBe('pass');
  });
});

describe('staticLocationStep', () => {
  it('flags the fifth identical position in a row', () => {
    expect(staticLocationStep([CENTER, CENTER, CENTER, CENTER].map((point) => placed(point)), placed(CENTER))).toMatchObject({ outcome: 'flag', flag: 'STATIC_LOCATION' });
  });

  it('passes with four in a row, or one differing in the 6th decimal place', () => {
    expect(staticLocationStep([CENTER, CENTER, CENTER].map((point) => placed(point)), placed(CENTER)).outcome).toBe('pass');
    const moved = { lat: CENTER.lat + 0.000001, lng: CENTER.lng };
    expect(staticLocationStep([CENTER, CENTER, moved, CENTER].map((point) => placed(point)), placed(CENTER)).outcome).toBe('pass');
  });

  it('compares at the stored precision, so a difference in the 7th decimal place counts as identical', () => {
    const noise = { lat: CENTER.lat + 0.0000001, lng: CENTER.lng };
    expect(staticLocationStep([noise, CENTER, CENTER, CENTER].map((point) => placed(point)), placed(CENTER)).outcome).toBe('flag');
  });

  it('does not flag repeated coarse network estimates as static location', () => {
    const coarse = [CENTER, CENTER, CENTER, CENTER].map((point) => placed(point, 500));
    expect(staticLocationStep(coarse, placed(CENTER, 500))).toMatchObject({ outcome: 'pass' });
  });

  it('looks only at the four most recent', () => {
    const elsewhere = north(500);
    expect(staticLocationStep([CENTER, CENTER, CENTER, CENTER, elsewhere].map((point) => placed(point)), placed(CENTER)).outcome).toBe('flag');
    expect(staticLocationStep([elsewhere, CENTER, CENTER, CENTER].map((point) => placed(point)), placed(CENTER)).outcome).toBe('pass');
  });
});

describe('punchOutcome', () => {
  it('is ACCEPTED, FLAGGED, or REJECTED, with flags in enum order once each', () => {
    expect(punchOutcome([idempotencyStep(null)])).toEqual({ status: 'ACCEPTED', flags: [], rejection: null });
    expect(punchOutcome([clockSkewStep(at(600), T0, 5), accuracyStep(200, 100), accuracyStep(300, 100)])).toEqual({
      status: 'FLAGGED',
      flags: ['LOW_ACCURACY', 'CLOCK_SKEW'],
      rejection: null,
    });
    expect(punchOutcome([outsideFenceStep('BLOCK', false, 0), accuracyStep(200, 100)])).toEqual({
      status: 'REJECTED',
      flags: ['LOW_ACCURACY', 'OUTSIDE_GEOFENCE'],
      rejection: 'NO_ACTIVE_GEOFENCE',
    });
  });
});

describe('evaluatePunch', () => {
  const base: PunchEvaluationInput = {
    type: 'IN',
    serverTime: T0,
    clientTime: T0,
    position: north(10),
    accuracyM: 15,
    hasSelfie: false,
    existingByKey: null,
    lastCounted: null,
    openSessionClosesAt: null,
    lastPlaced: null,
    recentPositions: [],
    fences: [{ id: 'f1', radiusM: 100, ...CENTER }],
    policy: {
      outsideFencePolicy: 'FLAG',
      accuracyThresholdM: 100,
      duplicatePunchWindowSeconds: 60,
      clockSkewLimitMinutes: 5,
      impossibleTravelKmh: 250,
      selfieRequired: false,
    },
  };

  it('accepts a clean punch, running every step in order', () => {
    const decision = evaluatePunch(base);
    expect(decision).toMatchObject({ kind: 'save', status: 'ACCEPTED', flags: [], geofenceId: 'f1', withinGeofence: true });
    expect(decision.steps.map((step) => step.step)).toEqual([
      'idempotency',
      'duplicate',
      'state',
      'selfie',
      'geofence',
      'accuracy',
      'outside-fence-policy',
      'clock-skew',
      'impossible-travel',
      'static-location',
    ]);
  });

  it('replays by key before anything else, even when the state would refuse', () => {
    const decision = evaluatePunch({ ...base, existingByKey: { id: 'p9' }, lastCounted: { id: 'p1', type: 'IN', serverTime: at(-3600) } });
    expect(decision).toMatchObject({ kind: 'replay', punchId: 'p9' });
    expect(decision.steps).toHaveLength(1);
  });

  it('replays a duplicate before the state check would refuse it', () => {
    const decision = evaluatePunch({ ...base, serverTime: at(30), lastCounted: { id: 'p1', type: 'IN', serverTime: T0 } });
    expect(decision).toMatchObject({ kind: 'replay', punchId: 'p1' });
  });

  it('refuses on state, then on a missing selfie', () => {
    expect(evaluatePunch({ ...base, type: 'OUT' })).toMatchObject({ kind: 'refuse', code: 'not-checked-in' });
    expect(evaluatePunch({ ...base, policy: { ...base.policy, selfieRequired: true } })).toMatchObject({
      kind: 'refuse',
      code: 'selfie-required',
    });
  });

  it('keeps evaluating after a BLOCK rejection, so the rejected punch carries its other flags', () => {
    const decision = evaluatePunch({
      ...base,
      position: north(5000),
      clientTime: at(900),
      policy: { ...base.policy, outsideFencePolicy: 'BLOCK' },
    });
    expect(decision).toMatchObject({ kind: 'save', status: 'REJECTED', rejection: 'OUTSIDE_GEOFENCE', withinGeofence: false });
    expect(decision.kind === 'save' && decision.flags).toEqual(['OUTSIDE_GEOFENCE', 'CLOCK_SKEW']);
  });

  it('skips the clock-skew step for a queued punch, so the queue delay is not a device clock error', () => {
    const decision = evaluatePunch({ ...base, clientTime: at(900), skipClockSkew: true });
    expect(decision).toMatchObject({ kind: 'save', status: 'ACCEPTED', flags: [] });
    expect(decision.steps.find((step) => step.step === 'clock-skew')).toMatchObject({ outcome: 'pass', flag: null });
  });
});
