import type { DynamicModule, Provider, Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import request from 'supertest';
import type { App } from 'supertest/types.js';
import { expect, inject } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { type DrainJob, RecomputeDispatcher, type RecomputeJob } from '../../src/attendance/attendance-day.service.js';
import { SELFIE_VIEW_TTL_SECONDS, SelfieStorage, type StoredObject } from '../../src/attendance/selfie-storage.js';
import { AuthRepository } from '../../src/auth/auth.repository.js';
import { KeyedHasher } from '../../src/auth/keyed-hash.js';
import type { SecurityNoticeMessage } from '../../src/auth/notice/security-notice-messages.js';
import {
  SecurityNoticeDispatcher,
  type SecurityNoticeJob,
  type SecurityNoticeSender,
  SecurityNoticeService,
} from '../../src/auth/notice/security-notice.js';
import { createSmtpTransport, EmailOtpSender } from '../../src/auth/otp/email-otp-sender.js';
import { OtpDeliveryService, OtpDispatcher, type OtpDeliveryJob } from '../../src/auth/otp/otp-delivery.js';
import type { OtpMessage, OtpSender } from '../../src/auth/otp/otp-sender.js';
import type { InvitationMessage } from '../../src/users/invitation/invitation-messages.js';
import {
  EmailInvitationSender,
  InvitationDispatcher,
  type InvitationJob,
  type InvitationSender,
  InvitationService,
} from '../../src/users/invitation/invitation.js';
import { UsersRepository } from '../../src/users/users.repository.js';
import { DEV_SESSION_COOKIE, SESSION_COOKIE } from '../../src/auth/session-cookie.js';
import { API_PREFIX, configureApp } from '../../src/bootstrap.js';
import { Clock } from '../../src/common/clock.js';
import { type Env, parseEnv } from '../../src/config/env.js';
import type { Secrets } from '../../src/config/secrets.js';
import { PrismaService } from '../../src/prisma/prisma.service.js';
import { AttemptLimiter } from '../../src/rate-limit/attempt-limiter.js';
import { ATTACHMENT_PRESIGNER } from '../../src/tasks/task-attachments.service.js';

export const TEST_ORIGIN = 'http://app.test';

export function testEnv(overrides: Record<string, string> = {}): Env {
  return parseEnv({
    NODE_ENV: 'test',
    APP_BASE_URL: TEST_ORIGIN,
    PORT: '4000',
    LOG_LEVEL: 'silent',
    DATABASE_URL: inject('databaseUrls').app,
    REDIS_URL: inject('redisUrl'),
    SESSION_SECRET_FILE: 'unused-in-tests',
    MFA_ENCRYPTION_KEY_FILE: 'unused-in-tests',
    SMTP_HOST: 'localhost',
    SMTP_PORT: '1025',
    SMTP_FROM: 'no-reply@example.test',
    ...overrides,
  });
}

export function testSecrets(): Secrets {
  return { sessionSecret: randomBytes(32), mfaEncryptionKey: randomBytes(32) };
}

/** Starts at the real time, so database defaults and the app agree, and moves only when told. */
export class FakeClock extends Clock {
  private current = Date.now();

  now(): Date {
    return new Date(this.current);
  }

  advance(ms: number): void {
    this.current += ms;
  }
}

/** Captures the codes the worker would send, as the email sender would see them. */
export class OtpInbox implements OtpSender {
  readonly channel = 'EMAIL' as const;
  readonly sent: { recipient: string; message: OtpMessage }[] = [];

  send(recipient: string, message: OtpMessage): Promise<void> {
    this.sent.push({ recipient, message });
    return Promise.resolve();
  }

  latestCodeFor(recipient: string): string | undefined {
    return this.sent.findLast((s) => s.recipient === recipient)?.message.code;
  }
}

/** Captures security notices as the email sender would see them. */
export class NoticeInbox implements SecurityNoticeSender {
  readonly sent: { recipient: string; message: SecurityNoticeMessage }[] = [];

  send(recipient: string, message: SecurityNoticeMessage): Promise<void> {
    this.sent.push({ recipient, message });
    return Promise.resolve();
  }
}

class InlineSecurityNoticeDispatcher extends SecurityNoticeDispatcher {
  constructor(private readonly notices: SecurityNoticeService) {
    super();
  }

  dispatch(job: SecurityNoticeJob): Promise<void> {
    return this.notices.deliver(job);
  }
}

/** Captures invitation emails as the email sender would see them. */
export class InvitationInbox implements InvitationSender {
  readonly sent: { recipient: string; message: InvitationMessage }[] = [];

  send(recipient: string, message: InvitationMessage): Promise<void> {
    this.sent.push({ recipient, message });
    return Promise.resolve();
  }

  to(recipient: string) {
    return this.sent.filter((s) => s.recipient === recipient);
  }
}

class InlineInvitationDispatcher extends InvitationDispatcher {
  constructor(
    private readonly invitations: InvitationService,
    private readonly jobs: InvitationJob[],
  ) {
    super();
  }

  dispatch(job: InvitationJob): Promise<void> {
    this.jobs.push(structuredClone(job));
    return this.invitations.deliver(job);
  }
}

/** Runs the worker's delivery step inline, instead of through BullMQ. */
class InlineOtpDispatcher extends OtpDispatcher {
  constructor(private readonly delivery: OtpDeliveryService) {
    super();
  }

  dispatch(job: OtpDeliveryJob): Promise<void> {
    return this.delivery.deliver(job);
  }
}

/** Records recompute jobs as they would be queued. Set failure to make dispatch throw, as it does while Redis is down. */
export class RecomputeRecorder extends RecomputeDispatcher {
  readonly jobs: RecomputeJob[] = [];
  readonly drains: DrainJob[] = [];
  failure: Error | null = null;

  dispatch(job: RecomputeJob): Promise<void> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    this.jobs.push(structuredClone(job));
    return Promise.resolve();
  }

  drain(job: DrainJob): Promise<void> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    this.drains.push(structuredClone(job));
    return Promise.resolve();
  }
}

/** Selfie storage in memory: put stands in for the device's upload to the presigned URL. */
export class MemorySelfieStorage extends SelfieStorage {
  available = true;
  readonly objects = new Map<string, StoredObject>();

  presignUpload(key: string): Promise<string> {
    return Promise.resolve(`https://storage.example.test/selfies?key=${encodeURIComponent(key)}&signature=test`);
  }

  presignView(key: string): Promise<string> {
    return Promise.resolve(`https://storage.example.test/selfies?key=${encodeURIComponent(key)}&expires=${SELFIE_VIEW_TTL_SECONDS}&signature=test`);
  }

  head(key: string): Promise<StoredObject | null> {
    return Promise.resolve(this.objects.get(key) ?? null);
  }

  put(key: string, object: StoredObject = { size: 50_000, contentType: 'image/jpeg' }): void {
    this.objects.set(key, object);
  }
}

export interface TestAppOptions {
  /** Turns off the per-account and per-IP attempt limits, for tests that need more than 5 failures. */
  attemptLimits?: boolean;
  imports?: (Type | DynamicModule)[];
  controllers?: Type[];
  providers?: Provider[];
  env?: Record<string, string>;
  /** Share secrets between apps, so a session one app created is valid in the other. */
  secrets?: Secrets;
  /** Send OTP and invitation emails over SMTP to the local Mailpit, as the worker does, instead of the inboxes. */
  smtp?: boolean;
  /** Queue attendance recomputes in BullMQ, as production does, instead of recording them. */
  realRecompute?: boolean;
  /** Test-only DI overrides for feature adapters such as object storage. */
  overrides?: { token: unknown; value: unknown }[];
}

export interface TestApp {
  app: NestExpressApplication;
  server: App;
  clock: FakeClock;
  inbox: OtpInbox;
  notices: NoticeInbox;
  invitations: InvitationInbox;
  /** Every invitation job as it would be queued, to check that payloads carry ids only. */
  invitationJobs: InvitationJob[];
  recompute: RecomputeRecorder;
  selfies: MemorySelfieStorage;
  secrets: Secrets;
  close(): Promise<void>;
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const clock = new FakeClock();
  const inbox = new OtpInbox();
  const notices = new NoticeInbox();
  const invitations = new InvitationInbox();
  const invitationJobs: InvitationJob[] = [];
  const secrets = options.secrets ?? testSecrets();
  const mailpit = inject('mailpit');
  const env = testEnv({
    ...(options.smtp ? { SMTP_HOST: mailpit.smtpHost, SMTP_PORT: String(mailpit.smtpPort) } : {}),
    ...options.env,
  });
  const transport = options.smtp ? createSmtpTransport(env, secrets) : null;
  const otpSender: OtpSender = transport ? new EmailOtpSender(transport, env.SMTP_FROM) : inbox;
  const invitationSender: InvitationSender = transport ? new EmailInvitationSender(transport, env.SMTP_FROM) : invitations;
  const builder = Test.createTestingModule({
    imports: [
      AppModule.forRoot(env, secrets, { rateLimitKeyPrefix: `tt-test:${randomUUID()}:` }),
      ...(options.imports ?? []),
    ],
    controllers: options.controllers ?? [],
    providers: options.providers ?? [],
  })
    .overrideProvider(Clock)
    .useValue(clock)
    .overrideProvider(OtpDispatcher)
    .useFactory({
      inject: [PrismaService, AuthRepository, KeyedHasher],
      factory: (prisma: PrismaService, repo: AuthRepository, hasher: KeyedHasher) =>
        new InlineOtpDispatcher(new OtpDeliveryService(prisma, repo, hasher, clock, [otpSender])),
    })
    .overrideProvider(SecurityNoticeDispatcher)
    .useFactory({
      inject: [PrismaService, AuthRepository],
      factory: (prisma: PrismaService, repo: AuthRepository) =>
        new InlineSecurityNoticeDispatcher(new SecurityNoticeService(prisma, repo, notices)),
    })
    .overrideProvider(InvitationDispatcher)
    .useFactory({
      inject: [PrismaService, UsersRepository],
      factory: (prisma: PrismaService, repo: UsersRepository) =>
        new InlineInvitationDispatcher(new InvitationService(prisma, repo, clock, env, invitationSender), invitationJobs),
    })
    .overrideProvider(ATTACHMENT_PRESIGNER)
    .useValue({
      available: true,
      presignUpload: (objectKey: string) => Promise.resolve({ uploadUrl: `https://storage.test/${encodeURIComponent(objectKey)}?signature=test`, objectKey }),
    });
  const recompute = new RecomputeRecorder();
  const selfies = new MemorySelfieStorage();
  const moduleBuilder = builder.overrideProvider(SelfieStorage).useValue(selfies);
  for (const override of options.overrides ?? []) {
    moduleBuilder.overrideProvider(override.token as never).useValue(override.value);
  }
  if (!options.realRecompute) {
    builder.overrideProvider(RecomputeDispatcher).useValue(recompute);
  }
  if (options.attemptLimits === false) {
    moduleBuilder.overrideProvider(AttemptLimiter).useValue({ consume: () => Promise.resolve(), refund: () => Promise.resolve() });
  }
  const moduleRef = await builder.compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ bufferLogs: true });
  configureApp(app);
  await app.init();
  return {
    app,
    server: app.getHttpServer() as App,
    clock,
    inbox,
    notices,
    invitations,
    invitationJobs,
    recompute,
    selfies,
    secrets,
    close: async () => {
      await app.close();
      transport?.close();
    },
  };
}

/**
 * An address from the benchmarking range 198.18.0.0/15: not loopback, link-local, or private, so the
 * trusted-proxy rules treat it as the client. Large enough that tests in one app rarely share an IP bucket.
 */
export function randomClientIp(): string {
  return `198.${randomInt(18, 20)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

/** A request from the app's own origin, as a browser on APP_BASE_URL sends it. */
export function apiPost(server: App, path: string, ip = randomClientIp()) {
  return request(server).post(`/${API_PREFIX}${path}`).set('Origin', TEST_ORIGIN).set('X-Forwarded-For', ip);
}

export function apiGet(server: App, path: string, ip = randomClientIp()) {
  return request(server).get(`/${API_PREFIX}${path}`).set('X-Forwarded-For', ip);
}

export function apiPatch(server: App, path: string, ip = randomClientIp()) {
  return request(server).patch(`/${API_PREFIX}${path}`).set('Origin', TEST_ORIGIN).set('X-Forwarded-For', ip);
}

export function apiDelete(server: App, path: string, ip = randomClientIp()) {
  return request(server).delete(`/${API_PREFIX}${path}`).set('Origin', TEST_ORIGIN).set('X-Forwarded-For', ip);
}

/** Any method, for tests that walk the route table. */
export function apiRequest(server: App, method: 'get' | 'post' | 'put' | 'patch' | 'delete', path: string) {
  const req = request(server)[method](`/${API_PREFIX}${path}`).set('X-Forwarded-For', randomClientIp());
  return method === 'get' ? req : req.set('Origin', TEST_ORIGIN);
}

/** Supertest types bodies as any. Tests name the shape they expect. */
export function bodyOf<T>(response: request.Response): T {
  return response.body as T;
}

export interface Problem {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance: string;
  errors?: { field: string; messages: string[] }[];
}

/** The Problem Details body without requestId, which differs on every request. */
export function problemOf(response: request.Response): Problem {
  const { requestId, ...problem } = bodyOf<Problem & { requestId?: string }>(response);
  expect(typeof requestId).toBe('string');
  return problem;
}

/** The session cookie's name, its Set-Cookie line, and the Cookie header that sends it back. */
export function sessionCookieFrom(response: request.Response): { name: string; setCookie: string; header: string } {
  const lines = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
  for (const name of [SESSION_COOKIE, DEV_SESSION_COOKIE]) {
    const setCookie = lines.find((line) => line.startsWith(`${name}=`));
    if (setCookie) {
      return { name, setCookie, header: setCookie.split(';')[0] };
    }
  }
  throw new Error('Response has no session cookie');
}
