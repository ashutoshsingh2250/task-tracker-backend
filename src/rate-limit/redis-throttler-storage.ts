import { Logger } from '@nestjs/common';
import type { ThrottlerStorage } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { DomainError } from '../common/problems.js';

// KEYS: hits, block. ARGV: ttl ms, limit, block duration ms.
// Fixed window: the first hit starts the window. Going over the limit sets the block key and restarts
// counting, so the window after a block starts empty. Returns hits, window ms left, blocked (0/1), block ms left.
const INCREMENT_SCRIPT = `
local ttl = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local block = tonumber(ARGV[3])
local blockLeft = redis.call('PTTL', KEYS[2])
if blockLeft > 0 then
  local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
  return {hits, math.max(redis.call('PTTL', KEYS[1]), 0), 1, blockLeft}
end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then
  redis.call('PEXPIRE', KEYS[1], ttl)
end
local windowLeft = redis.call('PTTL', KEYS[1])
if hits > limit then
  if block > 0 then
    redis.call('SET', KEYS[2], '1', 'PX', block)
    redis.call('DEL', KEYS[1])
    return {hits, windowLeft, 1, block}
  end
  return {hits, windowLeft, 1, windowLeft}
end
return {hits, windowLeft, 0, 0}
`;

// KEYS: hits. Takes back one hit, never below zero.
const REFUND_SCRIPT = `
local hits = tonumber(redis.call('GET', KEYS[1]) or '0')
if hits > 0 then
  redis.call('DECR', KEYS[1])
end
return hits
`;

type StorageRecord = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/** Without the counters no limit can be enforced. Routes that must be limited are refused with this error. */
export class RateLimitUnavailableError extends DomainError {
  constructor() {
    super({
      status: 503,
      code: 'rate-limit-unavailable',
      title: 'Service unavailable',
      detail: 'Try again in a minute.',
      headers: { 'Retry-After': '60' },
    });
  }
}

/**
 * Throttler storage in Redis, so limits hold across API instances and restarts. When Redis cannot be reached it
 * throws RateLimitUnavailableError, and the caller decides: auth checks refuse the request, other routes go on.
 */
export class RedisThrottlerStorage implements ThrottlerStorage {
  private readonly logger = new Logger(RedisThrottlerStorage.name);

  constructor(
    private readonly redis: Redis,
    private readonly keyPrefix: string,
  ) {}

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<StorageRecord> {
    const base = this.baseKey(throttlerName, key);
    let result: unknown;
    try {
      result = await this.redis.eval(INCREMENT_SCRIPT, 2, `${base}:hits`, `${base}:block`, ttl, limit, blockDuration);
    } catch (error) {
      this.logger.error(`Rate limit store unavailable: ${error instanceof Error ? error.message : String(error)}`);
      throw new RateLimitUnavailableError();
    }
    const [hits, windowLeft, blocked, blockLeft] = result as [number, number, number, number];
    return {
      totalHits: hits,
      timeToExpire: Math.ceil(windowLeft / 1000),
      isBlocked: blocked === 1,
      timeToBlockExpire: Math.ceil(blockLeft / 1000),
    };
  }

  async refund(key: string, throttlerName: string): Promise<void> {
    await this.redis.eval(REFUND_SCRIPT, 1, `${this.baseKey(throttlerName, key)}:hits`);
  }

  private baseKey(throttlerName: string, key: string): string {
    return `${this.keyPrefix}${throttlerName}:${key}`;
  }
}
