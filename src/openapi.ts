import type { DynamicModule, INestApplication, Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, type OpenAPIObject, SwaggerModule } from '@nestjs/swagger';

export function createOpenApiDocument(app: INestApplication): OpenAPIObject {
  const config = new DocumentBuilder().setTitle('Task Tracker API').setVersion('1').build();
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
