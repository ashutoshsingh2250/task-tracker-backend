import { Controller, Get, Injectable, type INestApplication, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, DEFAULT_RATE_LIMIT } from '../src/app.module.js';
import { API_PREFIX, configureApp } from '../src/bootstrap.js';
import { parseEnv } from '../src/config/env.js';
import { generateOpenApiDocument } from '../src/openapi.js';

const env = parseEnv({
  NODE_ENV: 'test',
  PORT: '4000',
  LOG_LEVEL: 'silent',
  DATABASE_URL: 'postgresql://app_user@localhost:5432/tasktracker',
  REDIS_URL: 'redis://localhost:6379',
});

@Injectable()
class ProbeService {
  status() {
    return { status: 'ok' };
  }
}

@Controller('e2e-probe')
class ProbeController {
  constructor(private readonly probe: ProbeService) {}

  @Get()
  get() {
    return this.probe.status();
  }
}

@Module({
  imports: [AppModule.forRoot(env)],
  controllers: [ProbeController],
  providers: [ProbeService],
})
class E2eModule {}

const PROBE_PATH = `/${API_PREFIX}/e2e-probe`;

async function createApp(): Promise<INestApplication<App>> {
  const moduleRef = await Test.createTestingModule({ imports: [E2eModule] }).compile();
  const app = moduleRef.createNestApplication<INestApplication<App>>({ bufferLogs: true });
  configureApp(app);
  await app.init();
  return app;
}

describe('App bootstrap', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await createApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('serves the OpenAPI document', async () => {
    const response = await request(app.getHttpServer()).get(`/${API_PREFIX}/openapi.json`).expect(200);
    expect(response.body).toHaveProperty('openapi');
  });

  it('exports the same OpenAPI document it serves', async () => {
    const served = await request(app.getHttpServer()).get(`/${API_PREFIX}/openapi.json`).expect(200);
    const exported = await generateOpenApiDocument(E2eModule, API_PREFIX);
    expect(exported.paths).toHaveProperty(PROBE_PATH);
    expect(exported).toEqual(served.body);
  });

  it('echoes a safe request ID', async () => {
    const response = await request(app.getHttpServer())
      .get(`/${API_PREFIX}/openapi.json`)
      .set('X-Request-Id', 'e2e-request-1');
    expect(response.headers['x-request-id']).toBe('e2e-request-1');
  });

  it('resolves constructor injection in a controller', async () => {
    const response = await request(app.getHttpServer()).get(PROBE_PATH).expect(200);
    expect(response.body).toEqual({ status: 'ok' });
  });
});

describe('Global rate limit', () => {
  let app: INestApplication<App>;

  beforeAll(async () => {
    app = await createApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('rejects requests over the limit with 429', async () => {
    const server = app.getHttpServer();
    for (let i = 0; i < DEFAULT_RATE_LIMIT.limit; i += 1) {
      await request(server).get(PROBE_PATH).expect(200);
    }
    await request(server).get(PROBE_PATH).expect(429);
  });
});
