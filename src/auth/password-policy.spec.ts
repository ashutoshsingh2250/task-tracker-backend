import { describe, expect, it } from 'vitest';
import { checkPassword, PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from './password-policy.js';

describe('checkPassword', () => {
  it('accepts 12 to 128 characters', () => {
    expect(checkPassword('a'.repeat(PASSWORD_MIN_LENGTH))).toEqual([]);
    expect(checkPassword('a'.repeat(PASSWORD_MAX_LENGTH))).toEqual([]);
  });

  it('rejects 11 characters and 129 characters', () => {
    expect(checkPassword('a'.repeat(PASSWORD_MIN_LENGTH - 1))).toEqual(['too-short']);
    expect(checkPassword('a'.repeat(PASSWORD_MAX_LENGTH + 1))).toEqual(['too-long']);
  });

  it('counts code points, not UTF-16 units', () => {
    // Each of these is one code point but two UTF-16 units.
    expect(checkPassword('😀'.repeat(PASSWORD_MIN_LENGTH))).toEqual([]);
    expect(checkPassword('😀'.repeat(PASSWORD_MIN_LENGTH - 1))).toEqual(['too-short']);
    expect(checkPassword('😀'.repeat(PASSWORD_MAX_LENGTH))).toEqual([]);
  });

  it('rejects a password equal to the email, ignoring case and outer spaces', () => {
    expect(checkPassword('asha.verma@example.com', 'asha.verma@example.com')).toEqual(['equals-email']);
    expect(checkPassword(' Asha.Verma@Example.com ', 'asha.verma@example.com')).toEqual(['equals-email']);
  });

  it('allows a password that only contains the email', () => {
    expect(checkPassword('asha.verma@example.com!', 'asha.verma@example.com')).toEqual([]);
  });

  it('reports every violation', () => {
    expect(checkPassword('a@b.co', 'a@b.co')).toEqual(['too-short', 'equals-email']);
  });
});
