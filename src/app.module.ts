import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { LoggerModule } from 'nestjs-pino';
import { AttendanceModule } from './attendance/attendance.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthGuard } from './auth/auth.guard.js';
import { AuthModule } from './auth/auth.module.js';
import { LeaveModule } from './leave/leave.module.js';
import { OriginGuard } from './auth/origin.guard.js';
import { loggerParams } from './common/logger.js';
import { OrgModule } from './org/org.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import type { Secrets } from './config/secrets.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { AppThrottlerGuard } from './rate-limit/app-throttler.guard.js';
import { DEFAULT_RATE_LIMIT_KEY_PREFIX, RateLimitModule } from './rate-limit/rate-limit.module.js';
import { RedisThrottlerStorage } from './rate-limit/redis-throttler-storage.js';
import { PermissionGuard } from './rbac/permission.guard.js';
import { RbacModule } from './rbac/rbac.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { RedisModule } from './redis/redis.module.js';
import { TasksModule } from './tasks/tasks.module.js';
import { TimesheetsModule } from './timesheets/timesheets.module.js';
import { UsersModule } from './users/users.module.js';
import { TenantsModule } from './tenants/tenants.module.js';

export const DEFAULT_RATE_LIMIT = { ttl: 60_000, limit: 120 };

export interface AppModuleOptions {
  /** Prefix for rate-limit keys in Redis. Tests use a unique prefix per app so runs do not share counters. */
  rateLimitKeyPrefix?: string;
}

@Module({})
export class AppModule {
  static forRoot(env: Env, secrets: Secrets, options: AppModuleOptions = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        LoggerModule.forRoot(loggerParams(env)),
        ConfigModule.forRoot(env, secrets),
        RedisModule.forRoot(env.REDIS_URL),
        RateLimitModule.forRoot(options.rateLimitKeyPrefix ?? DEFAULT_RATE_LIMIT_KEY_PREFIX),
        ThrottlerModule.forRootAsync({
          inject: [RedisThrottlerStorage],
          useFactory: (storage: RedisThrottlerStorage) => ({
            throttlers: [DEFAULT_RATE_LIMIT],
            storage,
            errorMessage: 'Too many requests. Try again in a minute.',
          }),
        }),
        BullModule.forRoot({ connection: { url: env.REDIS_URL } }),
        PrismaModule.forRoot(env.DATABASE_URL),
        AuthModule,
        RbacModule,
        OrgModule,
        AuditModule,
        ReportsModule,
        UsersModule,
        TenantsModule,
        AttendanceModule,
        TasksModule,
        TimesheetsModule,
        LeaveModule,
        NotificationsModule.forRoot(env, secrets),
      ],
      // Global guards run in this order: the CSRF origin check, the rate limit, the session, then permissions.
      providers: [
        { provide: APP_GUARD, useClass: OriginGuard },
        { provide: APP_GUARD, useClass: AppThrottlerGuard },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    };
  }
}
