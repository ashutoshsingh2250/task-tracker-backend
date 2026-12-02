import { Controller, Get, Injectable, Module, Req } from '@nestjs/common';
import type { Request } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule, DEFAULT_RATE_LIMIT } from '../src/app.module.js';
import { Public } from '../src/auth/auth-context.js';
import { API_PREFIX } from '../src/bootstrap.js';
import { generateOpenApiDocument } from '../src/openapi.js';
import { bodyOf, createTestApp, type TestApp, testEnv, testSecrets } from './support/test-app.js';

@Injectable()
class ProbeService {
  status() {
    return { status: 'ok' };
  }
}

@Public()
@Controller('e2e-probe')
class ProbeController {
  constructor(private readonly probe: ProbeService) {}

  @Get()
  get() {
    return this.probe.status();
  }

  @Get('ip')
  ip(@Req() request: Request) {
    return { ip: request.ip };
  }
}

const PROBE_PATH = `/${API_PREFIX}/e2e-probe`;

function createProbeApp(): Promise<TestApp> {
  return createTestApp({ controllers: [ProbeController], providers: [ProbeService] });
}

describe('App bootstrap', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createProbeApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('serves the OpenAPI document', async () => {
    const response = await request(t.server).get(`/${API_PREFIX}/openapi.json`).expect(200);
    expect(response.body).toHaveProperty('openapi');
  });

  it('exports the same OpenAPI document it serves', async () => {
    @Module({
      imports: [AppModule.forRoot(testEnv(), testSecrets())],
      controllers: [ProbeController],
      providers: [ProbeService],
    })
    class E2eModule {}

    const served = await request(t.server).get(`/${API_PREFIX}/openapi.json`).expect(200);
    const exported = await generateOpenApiDocument(E2eModule, API_PREFIX);
    expect(exported.paths).toHaveProperty(PROBE_PATH);
    expect(exported.paths).toHaveProperty(`/${API_PREFIX}/auth/login`);
    expect(exported).toEqual(served.body);
  });

  it('echoes a safe request ID', async () => {
    const response = await request(t.server).get(`/${API_PREFIX}/openapi.json`).set('X-Request-Id', 'e2e-request-1');
    expect(response.headers['x-request-id']).toBe('e2e-request-1');
  });

  it('resolves constructor injection in a controller', async () => {
    const response = await request(t.server).get(PROBE_PATH).expect(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  describe('client IP behind the proxy', () => {
    const ipFor = async (forwardedFor?: string) => {
      const call = request(t.server).get(`${PROBE_PATH}/ip`);
      const response = await (forwardedFor === undefined ? call : call.set('X-Forwarded-For', forwardedFor)).expect(200);
      return bodyOf<{ ip: string }>(response).ip;
    };

    it('takes the entry the proxy appended, the last one', async () => {
      expect(await ipFor('198.18.0.9')).toBe('198.18.0.9');
    });

    it('ignores entries a client put before it', async () => {
      expect(await ipFor('203.0.113.7, 198.18.0.9')).toBe('198.18.0.9');
      expect(await ipFor('10.0.0.1, 127.0.0.1, 198.18.0.9')).toBe('198.18.0.9');
    });

    it('does not trust a private address as a second proxy hop', async () => {
      expect(await ipFor('198.18.0.9, 10.0.0.1')).toBe('10.0.0.1');
    });

    it('uses the socket address without the header', async () => {
      expect(await ipFor()).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
    });
  });

  it('reports unknown routes as Problem Details', async () => {
    const response = await request(t.server).get(`/${API_PREFIX}/no-such-route`).expect(404);
    expect(response.headers['content-type']).toMatch(/^application\/problem\+json/);
    expect(response.body).toMatchObject({ type: 'about:blank', title: 'Not Found', status: 404, instance: `/${API_PREFIX}/no-such-route` });
  });
});

describe('Global rate limit (throttler with the Redis store)', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createProbeApp();
  });

  afterAll(async () => {
    await t.close();
  });

  it('rejects requests over the limit with 429 Problem Details and Retry-After', async () => {
    for (let i = 0; i < DEFAULT_RATE_LIMIT.limit; i += 1) {
      await request(t.server).get(PROBE_PATH).expect(200);
    }
    const response = await request(t.server).get(PROBE_PATH).expect(429);
    expect(response.headers['retry-after']).toMatch(/^\d+$/);
    expect(response.body).toMatchObject({ status: 429, title: 'Too Many Requests' });
  });

  it('sends RateLimit-Limit, RateLimit-Remaining, and RateLimit-Reset, without the X- prefix', async () => {
    const response = await request(t.server).get(PROBE_PATH).set('X-Forwarded-For', '198.18.0.78').expect(200);
    expect(response.headers['ratelimit-limit']).toBe(String(DEFAULT_RATE_LIMIT.limit));
    expect(response.headers['ratelimit-remaining']).toBe(String(DEFAULT_RATE_LIMIT.limit - 1));
    expect(Number(response.headers['ratelimit-reset'])).toBeGreaterThan(0);
    expect(Number(response.headers['ratelimit-reset'])).toBeLessThanOrEqual(DEFAULT_RATE_LIMIT.ttl / 1000);
    expect(Object.keys(response.headers).filter((name) => name.startsWith('x-ratelimit'))).toEqual([]);
  });

  it('counts per client IP, so another client is not affected', async () => {
    await request(t.server).get(PROBE_PATH).set('X-Forwarded-For', '198.18.0.77').expect(200);
  });
});
