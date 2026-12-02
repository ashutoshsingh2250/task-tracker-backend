import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { loggerParams } from './common/logger.js';
import type { Env } from './config/env.js';
import { PrismaModule } from './prisma/prisma.module.js';

export const DEFAULT_RATE_LIMIT = { ttl: 60_000, limit: 120 };

@Module({})
export class AppModule {
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot(loggerParams(env)),
        ThrottlerModule.forRoot([DEFAULT_RATE_LIMIT]),
        BullModule.forRoot({ connection: { url: env.REDIS_URL } }),
        PrismaModule.forRoot(env.DATABASE_URL),
      ],
      providers: [{ provide: APP_GUARD, useClass: ThrottlerGuard }],
    };
  }
}
