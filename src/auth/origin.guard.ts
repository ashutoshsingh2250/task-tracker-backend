import { type CanActivate, type ExecutionContext, Inject, Injectable, Logger } from '@nestjs/common';
import type { Request } from 'express';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { CrossOriginRequestError } from './auth.errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(url: string | undefined): string | null {
  if (!url) {
    return null;
  }
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/**
 * CSRF defense for cookie sessions (PROJECT_SPEC.md Section 8.1). A state-changing request must come from
 * APP_BASE_URL. Origin decides when the browser sends it; Referer is the fallback when Origin is missing.
 */
export function isAllowedOrigin(
  method: string,
  headers: { origin?: string; referer?: string },
  allowedOrigin: string,
): boolean {
  if (SAFE_METHODS.has(method.toUpperCase())) {
    return true;
  }
  if (headers.origin !== undefined) {
    return headers.origin === allowedOrigin;
  }
  return originOf(headers.referer) === allowedOrigin;
}

@Injectable()
export class OriginGuard implements CanActivate {
  private readonly logger = new Logger(OriginGuard.name);
  private readonly allowedOrigin: string;

  constructor(@Inject(ENV) env: Env) {
    this.allowedOrigin = new URL(env.APP_BASE_URL).origin;
  }

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') {
      return true;
    }
    const request = context.switchToHttp().getRequest<Request>();
    const { origin, referer } = request.headers;
    if (isAllowedOrigin(request.method, { origin, referer }, this.allowedOrigin)) {
      return true;
    }
    this.logger.warn(
      `Rejected ${request.method} ${request.path}: origin ${origin ?? 'missing'}, referer origin ${originOf(referer) ?? 'missing'}`,
    );
    throw new CrossOriginRequestError();
  }
}
