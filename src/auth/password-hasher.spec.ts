import argon2 from 'argon2';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hashPassword, PasswordHasher } from './password-hasher.js';

const OWASP_PARAMS = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/;

describe('PasswordHasher', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('hashes with Argon2id at the OWASP minimum (19 MiB, 2 iterations, 1 lane)', async () => {
    expect(await hashPassword('a long enough password')).toMatch(OWASP_PARAMS);
  });

  it('verifies a missing hash against a dummy with the same parameters, and returns false', async () => {
    const hasher = new PasswordHasher();
    await hasher.onModuleInit();
    const verify = vi.spyOn(argon2, 'verify');

    await expect(hasher.verify(null, 'any password at all')).resolves.toBe(false);
    await expect(hasher.verify(undefined, 'any password at all')).resolves.toBe(false);
    const real = await hasher.hash('the real password');
    await expect(hasher.verify(real, 'a wrong password')).resolves.toBe(false);
    await expect(hasher.verify(real, 'the real password')).resolves.toBe(true);

    expect(verify).toHaveBeenCalledTimes(4);
    for (const [target] of verify.mock.calls) {
      expect(target).toMatch(OWASP_PARAMS);
    }
  });

  it('asks for a rehash only when the parameters are weaker', async () => {
    const hasher = new PasswordHasher();
    expect(hasher.needsRehash(await hasher.hash('a long enough password'))).toBe(false);
    const weak = await argon2.hash('a long enough password', { type: argon2.argon2id, memoryCost: 4096, timeCost: 1, parallelism: 1 });
    expect(hasher.needsRehash(weak)).toBe(true);
  });
});
