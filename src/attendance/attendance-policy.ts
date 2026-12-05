import { z } from 'zod';

export const OUTSIDE_FENCE_POLICIES = ['BLOCK', 'FLAG', 'ALLOW'] as const;
export type OutsideFencePolicyValue = (typeof OUTSIDE_FENCE_POLICIES)[number];

/** A GPS fix less accurate than this is flagged (Section 8.3). Above 1000 m a fix cannot place anyone at a site. */
export const ACCURACY_THRESHOLD_LIMITS = { min: 5, max: 1000 } as const;

export interface AttendancePolicy {
  outsideFencePolicy: OutsideFencePolicyValue;
  accuracyThresholdM: number;
  duplicatePunchWindowSeconds: number;
  clockSkewLimitMinutes: number;
  impossibleTravelKmh: number;
  regularizationWindowDays: number;
  /** A day closes this long after its shift ends, or at local midnight if later. */
  dayCloseBufferMinutes: number;
  selfieRequired: boolean;
}

export type AttendancePolicyKey = keyof AttendancePolicy;
export type AttendancePolicyOverrides = Partial<AttendancePolicy>;

/** The deployment defaults that come from the environment (Section 13.6). */
export interface AttendanceEnvDefaults {
  GEO_OUTSIDE_FENCE_DEFAULT: OutsideFencePolicyValue;
  GEO_ACCURACY_THRESHOLD_M: number;
}

/** The safe range of every number. A tenant or site override outside it is rejected, and a stored one is ignored. */
export const POLICY_LIMITS = {
  accuracyThresholdM: ACCURACY_THRESHOLD_LIMITS,
  duplicatePunchWindowSeconds: { min: 10, max: 600 },
  clockSkewLimitMinutes: { min: 1, max: 60 },
  impossibleTravelKmh: { min: 50, max: 1200 },
  regularizationWindowDays: { min: 1, max: 60 },
  dayCloseBufferMinutes: { min: 0, max: 720 },
} as const;

const int = (limits: { min: number; max: number }) => z.number().int().min(limits.min).max(limits.max);

export const POLICY_FIELDS = {
  outsideFencePolicy: z.enum(OUTSIDE_FENCE_POLICIES),
  accuracyThresholdM: int(POLICY_LIMITS.accuracyThresholdM),
  duplicatePunchWindowSeconds: int(POLICY_LIMITS.duplicatePunchWindowSeconds),
  clockSkewLimitMinutes: int(POLICY_LIMITS.clockSkewLimitMinutes),
  impossibleTravelKmh: int(POLICY_LIMITS.impossibleTravelKmh),
  regularizationWindowDays: int(POLICY_LIMITS.regularizationWindowDays),
  dayCloseBufferMinutes: int(POLICY_LIMITS.dayCloseBufferMinutes),
  selfieRequired: z.boolean(),
} satisfies { [K in AttendancePolicyKey]: z.ZodType<AttendancePolicy[K]> };

export const POLICY_KEYS = Object.keys(POLICY_FIELDS) as AttendancePolicyKey[];

/** Section 8.3 defaults, with the outside-fence policy and accuracy threshold taken from the environment. */
export function defaultAttendancePolicy(env: AttendanceEnvDefaults): AttendancePolicy {
  return {
    outsideFencePolicy: env.GEO_OUTSIDE_FENCE_DEFAULT,
    accuracyThresholdM: env.GEO_ACCURACY_THRESHOLD_M,
    duplicatePunchWindowSeconds: 60,
    clockSkewLimitMinutes: 5,
    impossibleTravelKmh: 250,
    regularizationWindowDays: 7,
    dayCloseBufferMinutes: 180,
    selfieRequired: false,
  };
}

/** Reads stored overrides. Unknown keys, and values outside the safe range, are dropped. */
export function parsePolicyOverrides(raw: unknown): AttendancePolicyOverrides {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return {};
  }
  const overrides: Record<string, unknown> = {};
  for (const key of POLICY_KEYS) {
    const parsed = POLICY_FIELDS[key].safeParse((raw as Record<string, unknown>)[key]);
    if (parsed.success) {
      overrides[key] = parsed.data;
    }
  }
  return overrides;
}

/** The tenant's overrides, kept in `tenants.settings.attendance`. */
export function tenantPolicyOverrides(settings: unknown): AttendancePolicyOverrides {
  return parsePolicyOverrides((settings as { attendance?: unknown } | null)?.attendance);
}

/** The site's overrides: the outside-fence policy column plus the other keys from the JSON column. */
export function siteOverrides(site: { outsideFencePolicy: OutsideFencePolicyValue | null; attendancePolicy: unknown }): AttendancePolicyOverrides {
  const rest = parsePolicyOverrides(site.attendancePolicy);
  delete rest.outsideFencePolicy;
  return site.outsideFencePolicy ? { outsideFencePolicy: site.outsideFencePolicy, ...rest } : rest;
}

/**
 * The effective policy for a site: the deployment defaults, then the tenant's overrides, then the site's.
 * Pass no site overrides for the tenant-level policy.
 */
export function resolveAttendancePolicy(
  defaults: AttendancePolicy,
  tenant: AttendancePolicyOverrides,
  site: AttendancePolicyOverrides = {},
): AttendancePolicy {
  return { ...defaults, ...definedOnly(tenant), ...definedOnly(site) };
}

/** Applies a change to stored overrides. A null value removes the override, so the value falls back again. */
export function applyPolicyChange(
  current: AttendancePolicyOverrides,
  change: { [K in AttendancePolicyKey]?: AttendancePolicy[K] | null },
): AttendancePolicyOverrides {
  const next: Record<string, unknown> = { ...current };
  for (const key of POLICY_KEYS) {
    const value = change[key];
    if (value === null) {
      delete next[key];
    } else if (value !== undefined) {
      next[key] = value;
    }
  }
  return next;
}

function definedOnly(overrides: AttendancePolicyOverrides): AttendancePolicyOverrides {
  return Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
}
