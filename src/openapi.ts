import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';
import { DEV_SESSION_COOKIE, SESSION_COOKIE } from './auth/session-cookie.js';

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder()
    .setTitle('Task Tracker API')
    .setVersion('1')
    .addCookieAuth(
      SESSION_COOKIE,
      {
        type: 'apiKey',
        in: 'cookie',
        name: SESSION_COOKIE,
        description: `Named ${DEV_SESSION_COOKIE} in local development (NODE_ENV=development), where it is not Secure.`,
      },
      SESSION_COOKIE,
    )
    .build();
  return SwaggerModule.createDocument(app, config);
}

/**
 * Builds the document from the module graph alone. Preview mode skips provider
 * instantiation, so no database, Redis, or other connection is opened.
 */
export async function generateOpenApiDocument(
  rootModule: Type | DynamicModule,
  prefix: string,
): Promise<OpenAPIObject> {
  const app = await NestFactory.create(rootModule, { preview: true, logger: false });
  app.setGlobalPrefix(prefix);
  const document = createOpenApiDocument(app);
  await app.close();
  return document;
}

export function serializeOpenApiDocument(document: OpenAPIObject): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
