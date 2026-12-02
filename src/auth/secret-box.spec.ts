import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decryptSecret, encryptSecret } from './secret-box.js';

describe('secret box (AES-256-GCM)', () => {
  const key = randomBytes(32);
  const secret = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

  it('round-trips and does not contain the plaintext', () => {
    const sealed = encryptSecret(key, secret, 'tenant:user');
    expect(Buffer.from(sealed).includes(Buffer.from(secret))).toBe(false);
    expect(decryptSecret(key, sealed, 'tenant:user')).toBe(secret);
  });

  it('uses a fresh IV each time', () => {
    expect(Buffer.from(encryptSecret(key, secret, 'a'))).not.toEqual(Buffer.from(encryptSecret(key, secret, 'a')));
  });

  it('fails with another key, other additional data, or a changed byte', () => {
    const sealed = encryptSecret(key, secret, 'tenant:user');
    expect(() => decryptSecret(randomBytes(32), sealed, 'tenant:user')).toThrow();
    expect(() => decryptSecret(key, sealed, 'tenant:other-user')).toThrow();
    const tampered = Buffer.from(sealed);
    tampered[tampered.length - 1] ^= 1;
    expect(() => decryptSecret(key, tampered, 'tenant:user')).toThrow();
  });

  it('rejects an unknown version byte', () => {
    const sealed = Buffer.from(encryptSecret(key, secret, 'a'));
    sealed[0] = 9;
    expect(() => decryptSecret(key, sealed, 'a')).toThrow(/Unsupported/);
  });
});
