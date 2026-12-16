import { writeFileSync } from 'node:fs';
import { AppModule } from './app.module.js';
import { OperatorModule } from './tenants/operator.js';
import { API_PREFIX } from './bootstrap.js';
import { parseEnv } from './config/env.js';
import type { Secrets } from './config/secrets.js';
import { generateOpenApiDocument, serializeOpenApiDocument } from './openapi.js';

// Placeholder values satisfy the schema only. Preview mode never connects to them or reads the secret files.
const env = parseEnv({
  NODE_ENV: 'production',
  APP_BASE_URL: 'https://app.example.com',
  PORT: '4000',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://localhost:5432/openapi-export',
  REDIS_URL: 'redis://localhost:6379',
  SESSION_SECRET_FILE: '/run/secrets/unused',
  MFA_ENCRYPTION_KEY_FILE: '/run/secrets/unused',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'no-reply@example.com',
});
const secrets: Secrets = { sessionSecret: Buffer.alloc(32), mfaEncryptionKey: Buffer.alloc(32) };

const outputPath = process.argv[2] ?? 'openapi.json';
const document = await generateOpenApiDocument(AppModule.forRoot(env, secrets), API_PREFIX);
const operator = await generateOpenApiDocument(OperatorModule.register(null), API_PREFIX);
for (const path of Object.values(operator.paths)) path.servers = [{ url: 'http://127.0.0.1:4010' }];
Object.assign(document.paths, operator.paths);
Object.assign(document.components!.schemas!, operator.components!.schemas);
document.components!.securitySchemes!.operator = { type: 'http', scheme: 'bearer' };
writeFileSync(outputPath, serializeOpenApiDocument(document));
