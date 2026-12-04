import { Injectable, Logger } from '@nestjs/common';
import { KeyedHasher } from '../auth/keyed-hash.js';
import { DomainError } from '../common/problems.js';
import { RedisThrottlerStorage } from './redis-throttler-storage.js';

/** PROJECT_SPEC.md Section 8.1: 5 failed attempts per 15 minutes per account and per IP, on login and OTP. */
export const AUTH_ATTEMPT_WINDOW_MS = 15 * 60_000;
export const AUTH_ATTEMPT_LIMIT = 5;

/** Invitation emails per invited user (docs/DECISIONS.md, deliverable 7). */
export const INVITATION_WINDOW_MS = 60 * 60_000;
export const INVITATION_LIMIT = 3;

/**
 * auth: password, OTP, and TOTP checks. A successful check is refunded, so only failures count.
 * otp-send: requests that send a code. Every request counts.
 * invitation: invitation emails an administrator sends to one user. Every request counts.
 */
export type AttemptBucket = 'auth' | 'otp-send' | 'invitation';

const BUCKET_LIMITS: Record<AttemptBucket, { windowMs: number; limit: number }> = {
  auth: { windowMs: AUTH_ATTEMPT_WINDOW_MS, limit: AUTH_ATTEMPT_LIMIT },
  'otp-send': { windowMs: AUTH_ATTEMPT_WINDOW_MS, limit: AUTH_ATTEMPT_LIMIT },
  invitation: { windowMs: INVITATION_WINDOW_MS, limit: INVITATION_LIMIT },
};

export class TooManyAttemptsError extends DomainError {
  constructor(retryAfterSeconds: number) {
    super({
      status: 429,
      code: 'too-many-attempts',
      title: 'Too many attempts',
      detail: 'Wait a few minutes, then try again.',
      headers: { 'Retry-After': String(Math.max(1, retryAfterSeconds)) },
    });
  }
}

/** Counts attempts in the throttler's Redis storage. Keys are hashed, so Redis holds no emails or IPs. */
@Injectable()
export class AttemptLimiter {
  private readonly logger = new Logger(AttemptLimiter.name);

  constructor(
    private readonly storage: RedisThrottlerStorage,
    private readonly hasher: KeyedHasher,
  ) {}

  /** Counts one attempt against every key, and throws once any key is over the limit. */
  async consume(bucket: AttemptBucket, keys: string[]): Promise<void> {
    const { windowMs, limit } = BUCKET_LIMITS[bucket];
    for (const key of keys) {
      const record = await this.storage.increment(this.hasher.hash('rate-limit', key), windowMs, limit, windowMs, bucket);
      if (record.isBlocked) {
        throw new TooManyAttemptsError(record.timeToBlockExpire);
      }
    }
  }

  /** Runs after the check succeeded. A failed refund only leaves a count too high, so it is logged, not thrown. */
  async refund(bucket: AttemptBucket, keys: string[]): Promise<void> {
    try {
      for (const key of keys) {
        await this.storage.refund(this.hasher.hash('rate-limit', key), bucket);
      }
    } catch (error) {
      this.logger.warn(`Could not refund an attempt: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
