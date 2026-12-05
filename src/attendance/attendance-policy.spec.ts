import { describe, expect, it } from 'vitest';
import {
  applyPolicyChange,
  type AttendancePolicy,
  defaultAttendancePolicy,
  parsePolicyOverrides,
  POLICY_FIELDS,
  resolveAttendancePolicy,
  siteOverrides,
  tenantPolicyOverrides,
} from './attendance-policy.js';

const defaults = defaultAttendancePolicy({ GEO_OUTSIDE_FENCE_DEFAULT: 'FLAG', GEO_ACCURACY_THRESHOLD_M: 100 });

describe('attendance policy defaults', () => {
  it('uses the Section 8.3 values, with the outside-fence policy and accuracy from the environment', () => {
    expect(defaults).toEqual<AttendancePolicy>({
      outsideFencePolicy: 'FLAG',
      accuracyThresholdM: 100,
      duplicatePunchWindowSeconds: 60,
      clockSkewLimitMinutes: 5,
      impossibleTravelKmh: 250,
      regularizationWindowDays: 7,
      dayCloseBufferMinutes: 180,
      selfieRequired: false,
    });
    expect(defaultAttendancePolicy({ GEO_OUTSIDE_FENCE_DEFAULT: 'BLOCK', GEO_ACCURACY_THRESHOLD_M: 50 })).toMatchObject({
      outsideFencePolicy: 'BLOCK',
      accuracyThresholdM: 50,
    });
  });

  it('keeps every default inside its own safe range', () => {
    for (const [key, value] of Object.entries(defaults)) {
      expect(POLICY_FIELDS[key as keyof AttendancePolicy].safeParse(value).success, key).toBe(true);
    }
  });
});

describe('resolveAttendancePolicy', () => {
  it('applies the tenant over the defaults, and the site over the tenant, key by key', () => {
    const tenant = { outsideFencePolicy: 'BLOCK' as const, accuracyThresholdM: 80, selfieRequired: true };
    const site = { outsideFencePolicy: 'ALLOW' as const, regularizationWindowDays: 3 };

    expect(resolveAttendancePolicy(defaults, {})).toEqual(defaults);
    expect(resolveAttendancePolicy(defaults, tenant)).toEqual({ ...defaults, ...tenant });
    expect(resolveAttendancePolicy(defaults, tenant, site)).toEqual({
      ...defaults,
      outsideFencePolicy: 'ALLOW',
      accuracyThresholdM: 80,
      selfieRequired: true,
      regularizationWindowDays: 3,
    });
  });

  it('lets a site turn off something the tenant turned on', () => {
    expect(resolveAttendancePolicy(defaults, { selfieRequired: true }, { selfieRequired: false }).selfieRequired).toBe(false);
  });
});

describe('stored overrides', () => {
  it('drops unknown keys, wrong types, and values outside the safe range', () => {
    expect(
      parsePolicyOverrides({
        outsideFencePolicy: 'flag',
        accuracyThresholdM: 1001,
        duplicatePunchWindowSeconds: 30,
        clockSkewLimitMinutes: 2.5,
        impossibleTravelKmh: '300',
        regularizationWindowDays: 0,
        selfieRequired: true,
        somethingElse: 1,
      }),
    ).toEqual({ duplicatePunchWindowSeconds: 30, selfieRequired: true });
    expect(parsePolicyOverrides({ dayCloseBufferMinutes: 0 })).toEqual({ dayCloseBufferMinutes: 0 });
    expect(parsePolicyOverrides({ dayCloseBufferMinutes: 720 })).toEqual({ dayCloseBufferMinutes: 720 });
    expect(parsePolicyOverrides({ dayCloseBufferMinutes: 721 })).toEqual({});
    expect(parsePolicyOverrides({ dayCloseBufferMinutes: -1 })).toEqual({});
    expect(parsePolicyOverrides(null)).toEqual({});
    expect(parsePolicyOverrides([1, 2])).toEqual({});
    expect(parsePolicyOverrides('BLOCK')).toEqual({});
  });

  it('reads the tenant overrides from settings.attendance and ignores the other settings', () => {
    expect(tenantPolicyOverrides({ session: { idleMinutes: 10 }, attendance: { accuracyThresholdM: 50 } })).toEqual({ accuracyThresholdM: 50 });
    expect(tenantPolicyOverrides({})).toEqual({});
    expect(tenantPolicyOverrides(null)).toEqual({});
  });

  it('reads the site outside-fence policy from its column, never from the JSON', () => {
    expect(siteOverrides({ outsideFencePolicy: null, attendancePolicy: { outsideFencePolicy: 'BLOCK', clockSkewLimitMinutes: 2 } })).toEqual({
      clockSkewLimitMinutes: 2,
    });
    expect(siteOverrides({ outsideFencePolicy: 'ALLOW', attendancePolicy: null })).toEqual({ outsideFencePolicy: 'ALLOW' });
  });

  it('applies a change: values set an override, null removes it, absent keys stay', () => {
    const current = { accuracyThresholdM: 50, selfieRequired: true };
    expect(applyPolicyChange(current, { accuracyThresholdM: null, clockSkewLimitMinutes: 10 })).toEqual({
      selfieRequired: true,
      clockSkewLimitMinutes: 10,
    });
    expect(current).toEqual({ accuracyThresholdM: 50, selfieRequired: true });
  });
});
