import { writeFileSync } from 'node:fs';
import { AppModule } from './app.module.js';
import { API_PREFIX } from './bootstrap.js';
import { parseEnv } from './config/env.js';
import { generateOpenApiDocument, serializeOpenApiDocument } from './openapi.js';

// Placeholder values satisfy the schema only. Preview mode never connects to them.
const env = parseEnv({
  NODE_ENV: 'production',
  PORT: '4000',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://localhost:5432/openapi-export',
  REDIS_URL: 'redis://localhost:6379',
});

const outputPath = process.argv[2] ?? 'openapi.json';
const document = await generateOpenApiDocument(AppModule.forRoot(env), API_PREFIX);
writeFileSync(outputPath, serializeOpenApiDocument(document));
