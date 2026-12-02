import { randomBytes } from 'node:crypto';

export const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_BYTES = 10;

/** 80 random bits as four groups of five hex characters, for example 3f9a1-0c2de-77b40-a1e95. */
export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
  return Array.from({ length: count }, () =>
    randomBytes(RECOVERY_CODE_BYTES)
      .toString('hex')
      .match(/.{5}/g)!
      .join('-'),
  );
}

/** Accepts the code with or without dashes, spaces, or capitals. */
export function normalizeRecoveryCode(raw: string): string | null {
  const hex = raw.toLowerCase().replace(/[\s-]/g, '');
  return /^[0-9a-f]{20}$/.test(hex) ? hex : null;
}
