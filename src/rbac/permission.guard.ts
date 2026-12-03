import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AuthenticatedRequest } from '../auth/auth-context.js';
import { UnauthenticatedError } from '../auth/auth.errors.js';
import { AccessService } from './access.service.js';
import { type AccessRequest, routeAccess } from './rbac.decorators.js';
import { PermissionDeniedError } from './rbac.errors.js';

/**
 * Global, after the AuthGuard. Every route must be @Public(), @AnyAuthenticated(), or
 * @RequirePermission(...); anything else is denied at runtime. On permission routes the actor's grants are
 * loaded (no cache) and attached as request.access for the service's scope checks.
 */
@Injectable()
export class PermissionGuard implements CanActivate {
  private readonly logger = new Logger(PermissionGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') {
      return true;
    }
    const route = routeAccess(this.reflector, context.getHandler(), context.getClass());
    const request = context.switchToHttp().getRequest<AuthenticatedRequest & AccessRequest>();
    switch (route.kind) {
      case 'public':
        return true;
      case 'unmarked':
      case 'conflicting':
        this.logger.error(
          `Denied ${request.method} ${request.path}: route has ${route.kind === 'unmarked' ? 'no access marker' : `conflicting markers ${route.markers.join(', ')}`}`,
        );
        throw new PermissionDeniedError();
    }
    if (!request.user) {
      throw new UnauthenticatedError();
    }
    if (route.kind === 'any-authenticated') {
      return true;
    }
    const access = await this.access.load(request.user);
    if (!route.permissions.every((permission) => access.has(permission))) {
      throw new PermissionDeniedError();
    }
    request.access = access;
    return true;
  }
}
