import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Request, Response } from 'express';
import { REQUEST_ID_HEADER } from '../common/request-id.js';

/** Set on request.user by the global AuthGuard. */
export interface AuthContext {
  userId: string;
  tenantId: string;
  sessionId: string;
}

export type AuthenticatedRequest = Request & { user?: AuthContext };

/** Recorded on audit rows. */
export interface RequestMeta {
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

export const IS_PUBLIC = 'auth:public';
export const ALLOW_MFA_PENDING = 'auth:allow-mfa-pending';

/** The route needs no session. */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** The route accepts a session that has not finished MFA verification yet. */
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING, true);

export const CurrentUser = createParamDecorator((_data: unknown, context: ExecutionContext): AuthContext => {
  const user = context.switchToHttp().getRequest<AuthenticatedRequest>().user;
  if (!user) {
    throw new Error('CurrentUser used on a route without an authenticated session');
  }
  return user;
});

const USER_AGENT_MAX_LENGTH = 512;

export function requestMeta(request: Request, response: Response): RequestMeta {
  const requestId = response.getHeader(REQUEST_ID_HEADER);
  return {
    ip: request.ip,
    userAgent: request.headers['user-agent']?.slice(0, USER_AGENT_MAX_LENGTH) || undefined,
    requestId: typeof requestId === 'string' ? requestId : undefined,
  };
}
