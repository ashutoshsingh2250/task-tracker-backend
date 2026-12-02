import { Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyedHasher } from '../auth/keyed-hash.js';
import { AttemptLimiter } from './attempt-limiter.js';
import { RateLimitUnavailableError, RedisThrottlerStorage } from './redis-throttler-storage.js';

function storageWithFailingRedis() {
  const evalFn = vi.fn(() => Promise.reject(new Error('connect ECONNREFUSED 127.0.0.1:6379')));
  return { evalFn, storage: new RedisThrottlerStorage({ eval: evalFn } as unknown as Redis, 'test:') };
}

describe('rate limiting without Redis', () => {
  beforeEach(() => {
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('refuses the request when the counter cannot be read', async () => {
    const { storage } = storageWithFailingRedis();
    await expect(storage.increment('key', 60_000, 5, 60_000, 'default')).rejects.toBeInstanceOf(RateLimitUnavailableError);
  });

  it('fails an attempt check closed, with 503 and Retry-After', async () => {
    const { storage } = storageWithFailingRedis();
    const limiter = new AttemptLimiter(storage, new KeyedHasher({ sessionSecret: Buffer.alloc(32, 1), mfaEncryptionKey: Buffer.alloc(32) }));
    const error = await limiter.consume('auth', ['ip:198.18.0.1']).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RateLimitUnavailableError);
    expect(error).toMatchObject({ status: 503, code: 'rate-limit-unavailable', headers: { 'Retry-After': '60' } });
  });

  it('does not fail a check that already succeeded when the refund cannot be written', async () => {
    const { storage, evalFn } = storageWithFailingRedis();
    const limiter = new AttemptLimiter(storage, new KeyedHasher({ sessionSecret: Buffer.alloc(32, 1), mfaEncryptionKey: Buffer.alloc(32) }));
    await expect(limiter.refund('auth', ['ip:198.18.0.1', 'account:x'])).resolves.toBeUndefined();
    expect(evalFn).toHaveBeenCalled();
  });
});
