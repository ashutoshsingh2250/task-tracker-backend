import { type DynamicModule, Module } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { KeyedHasher } from '../auth/keyed-hash.js';
import { REDIS } from '../redis/redis.module.js';
import { AttemptLimiter } from './attempt-limiter.js';
import { RedisThrottlerStorage } from './redis-throttler-storage.js';

export const DEFAULT_RATE_LIMIT_KEY_PREFIX = 'tt:rate:';

@Module({})
export class RateLimitModule {
  static forRoot(keyPrefix: string): DynamicModule {
    return {
      module: RateLimitModule,
      global: true,
      providers: [
        {
          provide: RedisThrottlerStorage,
          inject: [REDIS],
          useFactory: (redis: Redis) => new RedisThrottlerStorage(redis, keyPrefix),
        },
        KeyedHasher,
        AttemptLimiter,
      ],
      exports: [RedisThrottlerStorage, KeyedHasher, AttemptLimiter],
    };
  }
}
