import { randomInt } from 'node:crypto';
import type { OtpPurpose } from '../../generated/prisma/client.js';

export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;

const OTP_CODE = /^\d{6}$/;

export function generateOtpCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0');
}

export function isOtpCode(value: string): boolean {
  return OTP_CODE.test(value);
}

/** The hashed message binds a code to one user and purpose. */
export function otpHashInput(userId: string, purpose: OtpPurpose, code: string): string {
  return `${userId}:${purpose}:${code}`;
}
