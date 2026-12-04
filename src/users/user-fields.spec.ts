import { describe, expect, it } from 'vitest';
import { cleanEmail, cleanEmployeeCode, cleanLocale, cleanPersonName, cleanPhone, cleanTimezone, NAME_MAX_LENGTH } from './user-fields.js';

describe('user fields', () => {
  it('lowercases and trims emails', () => {
    expect(cleanEmail('  Test.Person@Example.TEST ')).toEqual({ ok: true, value: 'test.person@example.test' });
    expect(cleanEmail('not-an-email').ok).toBe(false);
    expect(cleanEmail('').ok).toBe(false);
    expect(cleanEmail(`${'a'.repeat(250)}@example.test`).ok).toBe(false);
  });

  it('accepts E.164 phones, with separators removed', () => {
    expect(cleanPhone('+91 98765-43210')).toEqual({ ok: true, value: '+919876543210' });
    expect(cleanPhone('')).toEqual({ ok: true, value: null });
    for (const bad of ['9876543210', '+0123456789', '+12', '+1234567890123456', '+91abc']) {
      expect(cleanPhone(bad).ok, bad).toBe(false);
    }
  });

  it('bounds names', () => {
    expect(cleanPersonName('  Test Person ')).toEqual({ ok: true, value: 'Test Person' });
    expect(cleanPersonName('   ').ok).toBe(false);
    expect(cleanPersonName('a'.repeat(NAME_MAX_LENGTH)).ok).toBe(true);
    expect(cleanPersonName('a'.repeat(NAME_MAX_LENGTH + 1)).ok).toBe(false);
    expect(cleanPersonName('two\nlines').ok).toBe(false);
  });

  it('accepts employee codes that start with a letter or digit', () => {
    expect(cleanEmployeeCode(' EMP-001 ')).toEqual({ ok: true, value: 'EMP-001' });
    expect(cleanEmployeeCode('')).toEqual({ ok: true, value: null });
    for (const bad of ['=1+1', '-12', '@x', 'has space', 'x'.repeat(51)]) {
      expect(cleanEmployeeCode(bad).ok, bad).toBe(false);
    }
  });

  it('checks locale and timezone', () => {
    expect(cleanLocale('')).toEqual({ ok: true, value: 'en' });
    expect(cleanLocale('HI')).toEqual({ ok: true, value: 'hi' });
    expect(cleanLocale('fr').ok).toBe(false);
    expect(cleanTimezone('Asia/Kolkata')).toEqual({ ok: true, value: 'Asia/Kolkata' });
    expect(cleanTimezone('')).toEqual({ ok: true, value: null });
    expect(cleanTimezone('IST').ok).toBe(false);
  });
});
