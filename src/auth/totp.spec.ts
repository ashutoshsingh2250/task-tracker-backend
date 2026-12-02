import { generateSync } from 'otplib';
import { describe, expect, it } from 'vitest';
import { createTotpSecret, TOTP_PERIOD_SECONDS, totpUri, verifyTotp } from './totp.js';

// A time in the middle of a 30-second step, so "one step either side" is unambiguous.
const NOW = new Date(Math.floor(Date.UTC(2026, 11, 2, 10) / 30_000) * 30_000 + 15_000);
const STEP = Math.floor(NOW.getTime() / 1000 / TOTP_PERIOD_SECONDS);

function codeAt(secret: string, offsetSteps: number): string {
  return generateSync({ secret, epoch: Math.floor(NOW.getTime() / 1000) + offsetSteps * TOTP_PERIOD_SECONDS });
}

describe('verifyTotp', () => {
  const secret = createTotpSecret();

  it('accepts the current code and returns its time step', () => {
    expect(verifyTotp(secret, codeAt(secret, 0), NOW, null)).toBe(STEP);
  });

  it('accepts a code from one step before or after, for clock drift', () => {
    expect(verifyTotp(secret, codeAt(secret, -1), NOW, null)).toBe(STEP - 1);
    expect(verifyTotp(secret, codeAt(secret, 1), NOW, null)).toBe(STEP + 1);
  });

  it('rejects a code from two steps away', () => {
    expect(verifyTotp(secret, codeAt(secret, -2), NOW, null)).toBeNull();
    expect(verifyTotp(secret, codeAt(secret, 2), NOW, null)).toBeNull();
  });

  it('rejects a code whose step was already used, so a code cannot be replayed', () => {
    const code = codeAt(secret, 0);
    expect(verifyTotp(secret, code, NOW, STEP)).toBeNull();
    expect(verifyTotp(secret, codeAt(secret, -1), NOW, STEP - 1)).toBeNull();
    expect(verifyTotp(secret, code, NOW, STEP - 1)).toBe(STEP);
  });

  it('rejects malformed codes without checking them', () => {
    for (const code of ['', '12345', '1234567', 'abcdef', ' 123456']) {
      expect(verifyTotp(secret, code, NOW, null)).toBeNull();
    }
  });

  it("rejects another secret's code", () => {
    const other = createTotpSecret();
    expect(verifyTotp(secret, codeAt(other, 0), NOW, null)).toBeNull();
  });
});

describe('totpUri', () => {
  it('builds an otpauth URI with the issuer and label', () => {
    const uri = totpUri('JBSWY3DPEHPK3PXP', 'user@example.test');
    expect(uri).toMatch(/^otpauth:\/\/totp\/Task%20Tracker:user%40example\.test\?/);
    expect(uri).toContain('secret=JBSWY3DPEHPK3PXP');
    expect(uri).toContain('issuer=Task%20Tracker');
  });
});
