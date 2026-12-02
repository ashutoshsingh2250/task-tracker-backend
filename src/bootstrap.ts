import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SwaggerModule } from '@nestjs/swagger';
import { Logger } from 'nestjs-pino';
import { requestIdMiddleware } from './common/request-id.js';
import { createOpenApiDocument } from './openapi.js';

export const API_PREFIX = 'api/v1';

export function configureApp(app: INestApplication): void {
  // Registered before Swagger so routes outside Nest's middleware chain also get a request ID.
  app.use(requestIdMiddleware);
  app.useLogger(app.get(Logger));
  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));

  const document = createOpenApiDocument(app);
  SwaggerModule.setup(`${API_PREFIX}/docs`, app, document, {
    jsonDocumentUrl: `${API_PREFIX}/openapi.json`,
  });

  app.enableShutdownHooks();
}
