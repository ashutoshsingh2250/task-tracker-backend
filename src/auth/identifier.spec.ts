import { describe, expect, it } from 'vitest';
import { normalizeIdentifier, normalizeSlug } from './identifier.js';
import { normalizeRecoveryCode, generateRecoveryCodes, RECOVERY_CODE_COUNT } from './recovery-codes.js';
import { readCookie } from './session-cookie.js';

describe('normalizeIdentifier', () => {
  it('lowercases and trims emails', () => {
    expect(normalizeIdentifier('  Asha.Verma@Example.COM ')).toEqual({ email: 'asha.verma@example.com' });
  });

  it('keeps digits and a leading + for phones', () => {
    expect(normalizeIdentifier('+91 98765-43210')).toEqual({ phone: '+919876543210' });
    expect(normalizeIdentifier('(022) 1234 5678')).toEqual({ phone: '02212345678' });
  });

  it('rejects values that are neither', () => {
    expect(normalizeIdentifier('asha')).toBeNull();
    expect(normalizeIdentifier('12345')).toBeNull();
  });
});

describe('normalizeSlug', () => {
  it('accepts tenant slugs and lowercases them', () => {
    expect(normalizeSlug(' Acme-Works ')).toBe('acme-works');
    expect(normalizeSlug('-acme')).toBeNull();
    expect(normalizeSlug("acme'; drop")).toBeNull();
  });
});

describe('recovery codes', () => {
  it('generates distinct codes of 80 bits', () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(RECOVERY_CODE_COUNT);
    for (const code of codes) {
      expect(code).toMatch(/^[0-9a-f]{5}(-[0-9a-f]{5}){3}$/);
    }
  });

  it('accepts a code without dashes or in capitals', () => {
    expect(normalizeRecoveryCode('3F9A1 0C2DE-77B40a1e95')).toBe('3f9a10c2de77b40a1e95');
    expect(normalizeRecoveryCode('3f9a1-0c2de')).toBeNull();
  });
});

describe('readCookie', () => {
  it('finds one cookie among several', () => {
    expect(readCookie('a=1; tt_session=abc.def; b=2', 'tt_session')).toBe('abc.def');
    expect(readCookie('tt_session_other=1', 'tt_session')).toBeUndefined();
    expect(readCookie(undefined, 'tt_session')).toBeUndefined();
    expect(readCookie('tt_session=%E0%A4', 'tt_session')).toBeUndefined();
  });
});
