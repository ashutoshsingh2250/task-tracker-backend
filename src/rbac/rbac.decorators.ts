import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC } from '../auth/auth-context.js';
import type { Access } from './access.js';
import type { Permission } from './permissions.js';

export const REQUIRED_PERMISSIONS = 'rbac:required-permissions';
export const ANY_AUTHENTICATED = 'rbac:any-authenticated';

/** The route needs every listed permission at some scope. Services still check scope for the record. */
export const RequirePermission = (...permissions: [Permission, ...Permission[]]) =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

/** Self-service: any signed-in user, acting on their own account only. */
export const AnyAuthenticated = () => SetMetadata(ANY_AUTHENTICATED, true);

export type RouteAccess =
  | { kind: 'public' }
  | { kind: 'any-authenticated' }
  | { kind: 'permission'; permissions: readonly Permission[] }
  | { kind: 'unmarked' }
  | { kind: 'conflicting'; markers: string[] };

/**
 * How a route is protected. Handler metadata overrides class metadata, per marker. A route must carry exactly
 * one of the three markers; the guard denies unmarked and conflicting routes, and the route-coverage test
 * fails on them.
 */
export function routeAccess(reflector: Reflector, handler: object, controller: object): RouteAccess {
  const targets = [handler, controller] as Parameters<Reflector['getAllAndOverride']>[1];
  const isPublic = reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC, targets) === true;
  const anyAuthenticated = reflector.getAllAndOverride<boolean | undefined>(ANY_AUTHENTICATED, targets) === true;
  const permissions = reflector.getAllAndOverride<Permission[] | undefined>(REQUIRED_PERMISSIONS, targets);
  const markers = [
    ...(isPublic ? ['@Public()'] : []),
    ...(anyAuthenticated ? ['@AnyAuthenticated()'] : []),
    ...(permissions?.length ? ['@RequirePermission()'] : []),
  ];
  if (markers.length > 1) {
    return { kind: 'conflicting', markers };
  }
  if (isPublic) {
    return { kind: 'public' };
  }
  if (anyAuthenticated) {
    return { kind: 'any-authenticated' };
  }
  if (permissions?.length) {
    return { kind: 'permission', permissions };
  }
  return { kind: 'unmarked' };
}

export type AccessRequest = Request & { access?: Access };

/** The actor's grants, loaded by the PermissionGuard. Only on @RequirePermission routes. */
export const CurrentAccess = createParamDecorator((_data: unknown, context: ExecutionContext): Access => {
  const access = context.switchToHttp().getRequest<AccessRequest>().access;
  if (!access) {
    throw new Error('CurrentAccess used on a route without @RequirePermission');
  }
  return access;
});
