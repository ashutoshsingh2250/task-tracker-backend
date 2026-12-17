import { type GeoPoint, haversineMeters, microDegrees } from './haversine.js';

/**
 * The server's evaluation of a punch (PROJECT_SPEC.md Section 8.3.2), as pure functions applied in a fixed
 * order. Each step returns a StepResult; evaluatePunch runs them and decides what the service does.
 * Order (docs/DECISIONS.md, "Punch evaluation"): idempotency, duplicate, state, selfie, geofence, accuracy,
 * outside-fence policy, clock skew, impossible travel, static location. Step 1 (authorization) is the route
 * guard; persisting, queueing, and notifying (12 to 14) are the service's.
 */

export type PunchKind = 'IN' | 'OUT';
export type PunchFlagValue =
  | 'LOW_ACCURACY'
  | 'OUTSIDE_GEOFENCE'
  | 'CLOCK_SKEW'
  | 'IMPOSSIBLE_TRAVEL'
  | 'STATIC_LOCATION'
  | 'MOCK_SUSPECTED'
  | 'OFFLINE_SYNC';
export type PunchStatusValue = 'ACCEPTED' | 'FLAGGED' | 'REJECTED';
export type OutsideFencePolicyValue = 'BLOCK' | 'FLAG' | 'ALLOW';
export type RejectionReasonValue = 'OUTSIDE_GEOFENCE' | 'NO_ACTIVE_GEOFENCE';

/** Enum order, so flags are stored in a stable order. */
export const PUNCH_FLAGS: readonly PunchFlagValue[] = [
  'LOW_ACCURACY',
  'OUTSIDE_GEOFENCE',
  'CLOCK_SKEW',
  'IMPOSSIBLE_TRAVEL',
  'STATIC_LOCATION',
  'MOCK_SUSPECTED',
  'OFFLINE_SYNC',
];

export type StepName =
  | 'idempotency'
  | 'duplicate'
  | 'state'
  | 'selfie'
  | 'geofence'
  | 'accuracy'
  | 'outside-fence-policy'
  | 'clock-skew'
  | 'impossible-travel'
  | 'static-location';

/**
 * pass: nothing to note. flag: saved with `flag`. reject: saved as REJECTED. replay: return the stored punch
 * `punchId`, no new row. refuse: answer with Problem Details `code`, nothing saved.
 */
export type StepOutcome = 'pass' | 'flag' | 'reject' | 'replay' | 'refuse';

export interface StepResult {
  step: StepName;
  outcome: StepOutcome;
  flag: PunchFlagValue | null;
  reason: string;
  punchId?: string;
  code?: RefusalCode;
  rejection?: RejectionReasonValue;
}

export type RefusalCode = 'already-checked-in' | 'not-checked-in' | 'selfie-required';

/** How many identical positions in a row (this punch included) count as static. */
export const STATIC_LOCATION_COUNT = 5;
/** Coarse network-based positions are commonly repeated and cannot support static-location detection. */
export const STATIC_LOCATION_MAX_ACCURACY_M = 100;

const pass = (step: StepName, reason: string): StepResult => ({ step, outcome: 'pass', flag: null, reason });
const flagged = (step: StepName, flag: PunchFlagValue, reason: string): StepResult => ({ step, outcome: 'flag', flag, reason });

// ---------------------------------------------------------------- 2. idempotency

/** A punch already stored with this user's idempotency key is returned as it is. */
export function idempotencyStep(existing: { id: string } | null): StepResult {
  return existing
    ? { step: 'idempotency', outcome: 'replay', flag: null, reason: 'A punch with this idempotency key exists.', punchId: existing.id }
    : pass('idempotency', 'New idempotency key.');
}

// ---------------------------------------------------------------- 4. duplicate (before the state check)

export interface CountedPunch {
  id: string;
  type: PunchKind;
  serverTime: Date;
}

/**
 * A punch of the same type as the user's last counted (not rejected) punch, within the window, is a repeat
 * of it: the earlier result is returned. The window is inclusive.
 */
export function duplicateStep(type: PunchKind, serverTime: Date, last: CountedPunch | null, windowSeconds: number): StepResult {
  if (last && last.type === type) {
    const elapsedMs = serverTime.getTime() - last.serverTime.getTime();
    if (elapsedMs >= 0 && elapsedMs <= windowSeconds * 1000) {
      return {
        step: 'duplicate',
        outcome: 'replay',
        flag: null,
        reason: `Same type as the punch ${Math.round(elapsedMs / 1000)} s ago, within the ${windowSeconds} s window.`,
        punchId: last.id,
      };
    }
  }
  return pass('duplicate', 'Not a repeat of the last punch.');
}

// ---------------------------------------------------------------- 3. state

/**
 * Whether the user's last counted punch is an IN that is still open at `at`: until its work date closes.
 * After the close the day is INCOMPLETE and a new IN is allowed (docs/DECISIONS.md, "Day close").
 */
export function hasOpenSession(last: CountedPunch | null, at: Date, closesAt: Date | null): boolean {
  return last !== null && last.type === 'IN' && closesAt !== null && at.getTime() < closesAt.getTime();
}

/** Check-in needs no open session; check-out needs one. */
export function stateStep(type: PunchKind, openSession: boolean): StepResult {
  if (type === 'IN' && openSession) {
    return { step: 'state', outcome: 'refuse', flag: null, reason: 'Already checked in.', code: 'already-checked-in' };
  }
  if (type === 'OUT' && !openSession) {
    return { step: 'state', outcome: 'refuse', flag: null, reason: 'Not checked in.', code: 'not-checked-in' };
  }
  return pass('state', type === 'IN' ? 'No open session.' : 'Closes the open session.');
}

// ---------------------------------------------------------------- selfie

export function selfieStep(required: boolean, hasSelfie: boolean): StepResult {
  if (required && !hasSelfie) {
    return { step: 'selfie', outcome: 'refuse', flag: null, reason: 'The policy requires a selfie.', code: 'selfie-required' };
  }
  return pass('selfie', required ? 'Selfie attached.' : 'No selfie required.');
}

// ---------------------------------------------------------------- 5. geofence

export interface Fence extends GeoPoint {
  id: string;
  radiusM: number;
}

export interface GeofenceEvaluation {
  result: StepResult;
  /** The nearest active fence, or null when the site has none. */
  geofenceId: string | null;
  distanceM: number | null;
  withinGeofence: boolean;
  fenceCount: number;
}

/** Distance to each fence; inside when at or below its radius. The nearest fence is recorded. */
export function geofenceStep(position: GeoPoint, fences: readonly Fence[]): GeofenceEvaluation {
  let nearest: { fence: Fence; distanceM: number } | null = null;
  let within = false;
  for (const fence of fences) {
    const distanceM = haversineMeters(position, fence);
    within ||= distanceM <= fence.radiusM;
    if (!nearest || distanceM < nearest.distanceM) {
      nearest = { fence, distanceM };
    }
  }
  const reason = !nearest
    ? 'The site has no active geofence.'
    : `${Math.round(nearest.distanceM)} m from the nearest geofence (radius ${nearest.fence.radiusM} m); ${within ? 'inside' : 'outside'}.`;
  return {
    result: pass('geofence', reason),
    geofenceId: nearest?.fence.id ?? null,
    distanceM: nearest ? nearest.distanceM : null,
    withinGeofence: within,
    fenceCount: fences.length,
  };
}

// ---------------------------------------------------------------- 6. accuracy

/** Flags a fix less precise than the threshold. Exactly at the threshold passes. */
export function accuracyStep(accuracyM: number, thresholdM: number): StepResult {
  return accuracyM > thresholdM
    ? flagged('accuracy', 'LOW_ACCURACY', `Accuracy ${accuracyM} m is worse than the ${thresholdM} m threshold.`)
    : pass('accuracy', `Accuracy ${accuracyM} m is within ${thresholdM} m.`);
}

// ---------------------------------------------------------------- 7. outside-fence policy

export function outsideFenceStep(policy: OutsideFencePolicyValue, withinGeofence: boolean, fenceCount: number): StepResult {
  if (withinGeofence) {
    return pass('outside-fence-policy', 'Inside a geofence.');
  }
  const where = fenceCount === 0 ? 'The site has no active geofence' : 'Outside every geofence';
  switch (policy) {
    case 'BLOCK':
      return {
        step: 'outside-fence-policy',
        outcome: 'reject',
        flag: 'OUTSIDE_GEOFENCE',
        reason: `${where}, and the policy is BLOCK.`,
        rejection: fenceCount === 0 ? 'NO_ACTIVE_GEOFENCE' : 'OUTSIDE_GEOFENCE',
      };
    case 'FLAG':
      return flagged('outside-fence-policy', 'OUTSIDE_GEOFENCE', `${where}, and the policy is FLAG.`);
    case 'ALLOW':
      return pass('outside-fence-policy', `${where}, and the policy is ALLOW.`);
  }
}

// ---------------------------------------------------------------- 8. clock skew

/** Flags a device clock more than the limit away from the server's. Exactly at the limit passes. */
export function clockSkewStep(clientTime: Date, serverTime: Date, limitMinutes: number): StepResult {
  const skewMs = Math.abs(clientTime.getTime() - serverTime.getTime());
  return skewMs > limitMinutes * 60_000
    ? flagged('clock-skew', 'CLOCK_SKEW', `The device clock is ${Math.round(skewMs / 1000)} s off, over the ${limitMinutes} min limit.`)
    : pass('clock-skew', `The device clock is within ${limitMinutes} min.`);
}

// ---------------------------------------------------------------- 9. impossible travel

export interface PlacedPunch extends GeoPoint {
  serverTime: Date;
  accuracyM: number | null;
}

/**
 * Speed from the previous punch. Both fixes' accuracy is taken off the distance first, so GPS noise between
 * two nearby punches is not travel. Exactly at the limit passes.
 */
export function impossibleTravelStep(previous: PlacedPunch | null, current: PlacedPunch, maxKmh: number): StepResult {
  if (!previous) {
    return pass('impossible-travel', 'No earlier punch to compare with.');
  }
  const distanceM = Math.max(0, haversineMeters(previous, current) - (previous.accuracyM ?? 0) - (current.accuracyM ?? 0));
  if (distanceM === 0) {
    return pass('impossible-travel', 'Within the fixes’ accuracy of the previous punch.');
  }
  const elapsedMs = current.serverTime.getTime() - previous.serverTime.getTime();
  const kmh = elapsedMs > 0 ? (distanceM / elapsedMs) * 3600 : Number.POSITIVE_INFINITY;
  return kmh > maxKmh
    ? flagged('impossible-travel', 'IMPOSSIBLE_TRAVEL', `${Math.round(kmh)} km/h from the previous punch, over ${maxKmh} km/h.`)
    : pass('impossible-travel', `${Math.round(kmh)} km/h from the previous punch.`);
}

// ---------------------------------------------------------------- 10. static location

/**
 * Flags the punch when it and the user's previous four precise punches (newest first) have identical
 * coordinates to 6 decimal places. Coarse fixes are excluded because network estimates often repeat.
 */
export function staticLocationStep(previous: readonly PlacedPunch[], current: PlacedPunch): StepResult {
  if ((current.accuracyM ?? Number.POSITIVE_INFINITY) > STATIC_LOCATION_MAX_ACCURACY_M) {
    return pass('static-location', 'The current position is too imprecise to compare.');
  }
  const needed = STATIC_LOCATION_COUNT - 1;
  if (previous.length < needed) {
    return pass('static-location', `Fewer than ${STATIC_LOCATION_COUNT} punches to compare.`);
  }
  const here = microDegrees(current);
  const same = previous.slice(0, needed).every((point) => {
    if ((point.accuracyM ?? Number.POSITIVE_INFINITY) > STATIC_LOCATION_MAX_ACCURACY_M) {
      return false;
    }
    const there = microDegrees(point);
    return there.lat === here.lat && there.lng === here.lng;
  });
  return same
    ? flagged('static-location', 'STATIC_LOCATION', `The last ${STATIC_LOCATION_COUNT} punches have identical coordinates.`)
    : pass('static-location', 'The position differs from recent punches.');
}

// ---------------------------------------------------------------- the whole evaluation

export interface PunchEvaluationInput {
  type: PunchKind;
  serverTime: Date;
  clientTime: Date;
  position: GeoPoint;
  accuracyM: number;
  hasSelfie: boolean;
  /** A stored punch of this user with the request's idempotency key. */
  existingByKey: { id: string } | null;
  /** The user's last counted (ACCEPTED or FLAGGED) punch. */
  lastCounted: CountedPunch | null;
  /** When the work date of lastCounted closes, if lastCounted is a check-in; null otherwise. */
  openSessionClosesAt: Date | null;
  /** The user's last counted (not rejected) device punch, for travel speed. */
  lastPlaced: PlacedPunch | null;
  /** Positions of the user's most recent punches, newest first. */
  recentPositions: readonly PlacedPunch[];
  fences: readonly Fence[];
  /**
   * When true, the device clock is not compared with the server's: the clientTime is a capture time that may
   * predate the sync by the queue delay, and the queue delay is not a clock error.
   */
  skipClockSkew?: boolean;
  policy: {
    outsideFencePolicy: OutsideFencePolicyValue;
    accuracyThresholdM: number;
    duplicatePunchWindowSeconds: number;
    clockSkewLimitMinutes: number;
    impossibleTravelKmh: number;
    selfieRequired: boolean;
  };
}

export type PunchDecision =
  | { kind: 'replay'; punchId: string; steps: StepResult[] }
  | { kind: 'refuse'; code: RefusalCode; steps: StepResult[] }
  | {
      kind: 'save';
      status: PunchStatusValue;
      flags: PunchFlagValue[];
      rejection: RejectionReasonValue | null;
      geofenceId: string | null;
      distanceM: number | null;
      withinGeofence: boolean;
      steps: StepResult[];
    };

/** Runs the steps in order. Replay and refuse stop the evaluation; reject does not, so a rejected punch keeps its flags. */
export function evaluatePunch(input: PunchEvaluationInput): PunchDecision {
  const steps: StepResult[] = [];
  const stop = (result: StepResult): PunchDecision | null => {
    steps.push(result);
    if (result.outcome === 'replay') {
      return { kind: 'replay', punchId: result.punchId!, steps };
    }
    if (result.outcome === 'refuse') {
      return { kind: 'refuse', code: result.code!, steps };
    }
    return null;
  };
  const { policy } = input;
  const early =
    stop(idempotencyStep(input.existingByKey)) ??
    stop(duplicateStep(input.type, input.serverTime, input.lastCounted, policy.duplicatePunchWindowSeconds)) ??
    stop(stateStep(input.type, hasOpenSession(input.lastCounted, input.serverTime, input.openSessionClosesAt))) ??
    stop(selfieStep(policy.selfieRequired, input.hasSelfie));
  if (early) {
    return early;
  }
  const fence = geofenceStep(input.position, input.fences);
  const current: PlacedPunch = { ...input.position, serverTime: input.serverTime, accuracyM: input.accuracyM };
  steps.push(
    fence.result,
    accuracyStep(input.accuracyM, policy.accuracyThresholdM),
    outsideFenceStep(policy.outsideFencePolicy, fence.withinGeofence, fence.fenceCount),
    input.skipClockSkew
      ? pass('clock-skew', 'Offline-synced punch: the queue delay is not a device clock error.')
      : clockSkewStep(input.clientTime, input.serverTime, policy.clockSkewLimitMinutes),
    impossibleTravelStep(input.lastPlaced, current, policy.impossibleTravelKmh),
    staticLocationStep(input.recentPositions, current),
  );
  return {
    kind: 'save',
    ...punchOutcome(steps),
    geofenceId: fence.geofenceId,
    distanceM: fence.distanceM,
    withinGeofence: fence.withinGeofence,
    steps,
  };
}

/** REJECTED if any step rejected, FLAGGED if any flagged, else ACCEPTED. Flags in enum order, once each. */
export function punchOutcome(steps: readonly StepResult[]): { status: PunchStatusValue; flags: PunchFlagValue[]; rejection: RejectionReasonValue | null } {
  const raised = new Set(steps.flatMap((step) => (step.flag ? [step.flag] : [])));
  const flags = PUNCH_FLAGS.filter((flag) => raised.has(flag));
  const rejected = steps.find((step) => step.outcome === 'reject');
  return {
    status: rejected ? 'REJECTED' : flags.length > 0 ? 'FLAGGED' : 'ACCEPTED',
    flags,
    rejection: rejected?.rejection ?? null,
  };
}
