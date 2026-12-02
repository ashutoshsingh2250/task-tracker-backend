import { generateSecret, generateURI, verifySync } from 'otplib';

export const TOTP_ISSUER = 'Task Tracker';
export const TOTP_PERIOD_SECONDS = 30;
/** Codes from one time step before or after the current one are accepted, for clock drift. */
export const TOTP_TOLERANCE_STEPS = 1;

const TOTP_CODE = /^\d{6}$/;

export function createTotpSecret(): string {
  return generateSecret();
}

export function totpUri(secret: string, label: string): string {
  return generateURI({ issuer: TOTP_ISSUER, label, secret, period: TOTP_PERIOD_SECONDS });
}

/**
 * Returns the time step the code belongs to, or null if it is not valid at now. A code from a step at or
 * before lastUsedStep is rejected, so each code works once.
 */
export function verifyTotp(secret: string, code: string, now: Date, lastUsedStep: number | null): number | null {
  if (!TOTP_CODE.test(code)) {
    return null;
  }
  const result = verifySync({
    secret,
    token: code,
    period: TOTP_PERIOD_SECONDS,
    epoch: Math.floor(now.getTime() / 1000),
    epochTolerance: TOTP_PERIOD_SECONDS * TOTP_TOLERANCE_STEPS,
    afterTimeStep: lastUsedStep ?? undefined,
  });
  return result.valid && 'timeStep' in result ? result.timeStep : null;
}
