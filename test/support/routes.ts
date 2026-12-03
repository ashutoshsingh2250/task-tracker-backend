import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { type RouteAccess, routeAccess } from '../../src/rbac/rbac.decorators.js';

export interface RegisteredRoute {
  method: 'get' | 'post' | 'put' | 'patch' | 'delete';
  /** Without the global prefix, for example /admin/roles/:roleId. */
  path: string;
  handler: string;
  access: RouteAccess;
}

const METHODS: Partial<Record<RequestMethod, RegisteredRoute['method']>> = {
  [RequestMethod.GET]: 'get',
  [RequestMethod.POST]: 'post',
  [RequestMethod.PUT]: 'put',
  [RequestMethod.PATCH]: 'patch',
  [RequestMethod.DELETE]: 'delete',
};

function joinPath(...parts: (string | undefined)[]): string {
  const joined = parts
    .filter((part): part is string => Boolean(part) && part !== '/')
    .map((part) => part.replace(/^\/+|\/+$/g, ''))
    .join('/');
  return `/${joined}`;
}

/**
 * Every route Nest registered, found the way the router finds them: each controller instance in the module
 * graph and each method with route metadata. Needs DiscoveryModule in the test app's imports.
 */
export function registeredRoutes(app: NestExpressApplication): RegisteredRoute[] {
  const discovery = app.get(DiscoveryService);
  const reflector = app.get(Reflector);
  const scanner = new MetadataScanner();
  const routes: RegisteredRoute[] = [];
  for (const wrapper of discovery.getControllers()) {
    const controller = wrapper.metatype as (new (...args: never[]) => object) | null;
    if (!controller) {
      continue;
    }
    const base = Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined;
    const prototype = controller.prototype as Record<string, unknown>;
    for (const name of scanner.getAllMethodNames(prototype)) {
      const handler = prototype[name] as object;
      const path = Reflect.getMetadata(PATH_METADATA, handler) as string | string[] | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as RequestMethod | undefined;
      if (path === undefined || method === undefined) {
        continue;
      }
      for (const basePath of ([] as (string | undefined)[]).concat(base)) {
        for (const handlerPath of ([] as string[]).concat(path)) {
          routes.push({
            method: METHODS[method] ?? 'get',
            path: joinPath(basePath, handlerPath),
            handler: `${controller.name}.${name}`,
            access: routeAccess(reflector, handler, controller),
          });
        }
      }
    }
  }
  return routes;
}
