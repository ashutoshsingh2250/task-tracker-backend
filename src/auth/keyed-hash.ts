import { Inject, Injectable } from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { SECRETS } from '../config/config.module.js';
import type { Secrets } from '../config/secrets.js';

/** Each purpose hashes into its own domain, so a value hashed for one purpose never matches another. */
export type HashPurpose = 'session' | 'otp' | 'recovery-code' | 'rate-limit';

/**
 * HMAC-SHA256 keyed with the session secret. Used for values with enough entropy or a short life
 * (session tokens, recovery codes, OTPs with an attempt limit), where a slow password hash is not needed.
 */
export function keyedHash(secret: Buffer, purpose: HashPurpose, value: string): string {
  return createHmac('sha256', secret).update(purpose).update('\0').update(value).digest('hex');
}

export function hashesMatch(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

@Injectable()
export class KeyedHasher {
  constructor(@Inject(SECRETS) private readonly secrets: Secrets) {}

  hash(purpose: HashPurpose, value: string): string {
    return keyedHash(this.secrets.sessionSecret, purpose, value);
  }
}
