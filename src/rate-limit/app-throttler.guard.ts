import { type CustomDecorator, type ExecutionContext, Injectable, Logger, SetMetadata } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import type { Request } from 'express';
import { RateLimitUnavailableError } from './redis-throttler-storage.js';

export const FAIL_CLOSED_RATE_LIMIT = 'failClosedRateLimit';

/**
 * Marks routes that must not run without a rate limit: login, password reset, OTP, and MFA. While the
 * Redis store is unreachable they return 503. Every other route then skips the global limit instead.
 */
export const FailClosedRateLimit = (): CustomDecorator => SetMetadata(FAIL_CLOSED_RATE_LIMIT, true);

/**
 * The global throttler, with the header names from PROJECT_SPEC.md Section 9 (RateLimit-Limit,
 * RateLimit-Remaining, RateLimit-Reset) and per-route behaviour when its store is down.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  private readonly outageLogger = new Logger(AppThrottlerGuard.name);

  override async onModuleInit(): Promise<void> {
    this.headerPrefix = 'RateLimit';
    await super.onModuleInit();
  }

  override async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return await super.canActivate(context);
    } catch (error) {
      if (!(error instanceof RateLimitUnavailableError)) {
        throw error;
      }
      if (this.reflector.getAllAndOverride<boolean>(FAIL_CLOSED_RATE_LIMIT, [context.getHandler(), context.getClass()])) {
        throw error;
      }
      const request = context.switchToHttp().getRequest<Request>();
      this.outageLogger.error(`Rate limit store unavailable; ${request.method} ${request.path} served without the global limit`);
      return true;
    }
  }
}
