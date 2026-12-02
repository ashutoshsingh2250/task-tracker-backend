import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { loadEnv } from './config/env.js';
import { loadSecrets } from './config/secrets.js';
import { WorkerModule } from './worker.module.js';

const env = loadEnv();
const secrets = loadSecrets(env);
const app = await NestFactory.createApplicationContext(WorkerModule.forRoot(env, secrets), {
  bufferLogs: true,
});
app.useLogger(app.get(Logger));
app.enableShutdownHooks();
