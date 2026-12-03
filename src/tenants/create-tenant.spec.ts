import { describe, expect, it } from 'vitest';
import { InvalidTenantInputError, validateTenantInput } from './create-tenant.js';

const VALID = { name: 'Fictional Works', slug: 'fictional-works', timezone: 'Asia/Kolkata' };

describe('validateTenantInput', () => {
  it('accepts valid input and trims the name', () => {
    expect(validateTenantInput({ ...VALID, name: '  Fictional Works ' })).toEqual(VALID);
    expect(validateTenantInput({ ...VALID, timezone: 'UTC' }).timezone).toBe('UTC');
  });

  it.each([
    ['name', { ...VALID, name: '   ' }],
    ['slug', { ...VALID, slug: 'Fictional' }],
    ['slug', { ...VALID, slug: '-works' }],
    ['slug', { ...VALID, slug: 'works-' }],
    ['slug', { ...VALID, slug: 'a'.repeat(64) }],
    ['timezone', { ...VALID, timezone: 'Mars/Olympus' }],
  ] as const)('rejects an invalid %s', (field, input) => {
    expect(() => validateTenantInput(input)).toThrow(InvalidTenantInputError);
    expect(() => validateTenantInput(input)).toThrow(`Invalid tenant ${field}`);
  });

  it('normalizes the first admin', () => {
    expect(validateTenantInput({ ...VALID, admin: { email: ' First.Admin@Example.Test ', name: ' First Admin ' } }).admin).toEqual({
      email: 'first.admin@example.test',
      name: 'First Admin',
    });
  });

  it.each([
    ['adminEmail', { email: 'not-an-email', name: 'First Admin' }],
    ['adminEmail', { email: '+919800000000', name: 'First Admin' }],
    ['adminName', { email: 'admin@example.test', name: '  ' }],
  ] as const)('rejects an invalid %s', (field, admin) => {
    expect(() => validateTenantInput({ ...VALID, admin })).toThrow(`Invalid tenant ${field}`);
  });
});
