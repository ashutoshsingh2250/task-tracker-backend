import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ALLOW_MFA_PENDING, type AuthenticatedRequest, IS_PUBLIC } from './auth-context.js';
import { MfaRequiredError, UnauthenticatedError } from './auth.errors.js';
import { SessionCookie } from './session-cookie.js';
import { SessionService } from './session.service.js';

/**
 * Global. Every route needs a valid session unless it is @Public(). A session that has not passed MFA
 * verification reaches only @AllowMfaPending() routes. Sets request.user.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
    private readonly cookie: SessionCookie,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) {
      return true;
    }
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const session = await this.sessions.authenticate(this.cookie.read(request.headers.cookie));
    if (!session) {
      throw new UnauthenticatedError();
    }
    if (session.mfaPending && !this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING, targets)) {
      throw new MfaRequiredError();
    }
    request.user = { userId: session.userId, tenantId: session.tenantId, sessionId: session.sessionId };
    return true;
  }
}
