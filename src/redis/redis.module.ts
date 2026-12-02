import {
  type DynamicModule,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { Redis } from 'ioredis';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

export const REDIS = Symbol('REDIS');

const CONNECT_TIMEOUT_MS = 2_000;

@Injectable()
class RedisLifecycle implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger('Redis');

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  /**
   * Without the offline queue, commands sent before the first connection would fail. Wait for it briefly, but
   * start anyway if Redis is down: the app then serves with the outage behaviour instead of not starting.
   */
  async onModuleInit(): Promise<void> {
    if (this.redis.status === 'ready') {
      return;
    }
    const ac = new AbortController();
    const ready = await Promise.race([
      once(this.redis, 'ready', { signal: ac.signal }).then(() => true),
      delay(CONNECT_TIMEOUT_MS, false, { signal: ac.signal }),
    ]).catch(() => false);
    ac.abort();
    if (!ready) {
      this.logger.error('Redis not reachable at startup; starting without it');
    }
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.redis.status === 'ready') {
      await this.redis.quit();
    } else {
      this.redis.disconnect();
    }
  }
}

/**
 * No offline queue, so while Redis is down a rate-limit check fails at once instead of waiting for the next
 * reconnect attempt. Auth routes then return 503 and other routes go on without the global limit.
 */
function createClient(url: string): Redis {
  const logger = new Logger('Redis');
  const redis = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: CONNECT_TIMEOUT_MS,
  });
  let healthy = true;
  redis.on('error', (error: Error) => {
    if (healthy) {
      healthy = false;
      logger.error(`Redis unavailable: ${error.message}`);
    }
  });
  redis.on('ready', () => {
    if (!healthy) {
      healthy = true;
      logger.log('Redis connection restored');
    }
  });
  return redis;
}

/** Shared client for rate limiting. BullMQ opens its own connections from the same URL. */
@Module({})
export class RedisModule {
  static forRoot(url: string): DynamicModule {
    return {
      module: RedisModule,
      global: true,
      providers: [{ provide: REDIS, useFactory: () => createClient(url) }, RedisLifecycle],
      exports: [REDIS],
    };
  }
}
