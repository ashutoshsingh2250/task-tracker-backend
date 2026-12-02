import { ValidationPipe } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { ProblemDetailsFilter } from './common/problem-details.filter.js';
import { validationErrorFactory } from './common/problems.js';
import { requestIdMiddleware } from './common/request-id.js';
import { trustProxyHop } from './common/trusted-proxy.js';
import { createOpenApiDocument } from './openapi.js';

export const API_PREFIX = 'api/v1';

export function configureApp(app: NestExpressApplication): void {
  // Registered before Swagger so routes outside Nest's middleware chain also get a request ID.
  app.use(requestIdMiddleware);
  app.useLogger(app.get(Logger));
  // request.ip feeds rate-limit keys and audit rows. See trustProxyHop for which X-Forwarded-For entry counts.
  app.set('trust proxy', trustProxyHop);
  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, exceptionFactory: validationErrorFactory }),
  );
  app.useGlobalFilters(new ProblemDetailsFilter());

  const document = createOpenApiDocument(app);
  SwaggerModule.setup(`${API_PREFIX}/docs`, app, document, {
    jsonDocumentUrl: `${API_PREFIX}/openapi.json`,
  });

  app.enableShutdownHooks();
}
