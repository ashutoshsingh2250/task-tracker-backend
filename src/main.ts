import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.js';
import { configureApp } from './bootstrap.js';
import { loadEnv } from './config/env.js';
import { loadSecrets } from './config/secrets.js';

const env = loadEnv();
const secrets = loadSecrets(env);
const app = await NestFactory.create<NestExpressApplication>(AppModule.forRoot(env, secrets), { bufferLogs: true });
configureApp(app);
await app.listen(env.PORT);
