import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECURITY_NOTICE_SENDER, SecurityNoticeService } from '../src/auth/notice/security-notice.js';
import { OtpDeliveryService } from '../src/auth/otp/otp-delivery.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { WorkerModule } from '../src/worker.module.js';
import { ownerClient } from './database/helpers.js';
import { seedTenant, seedUser } from './support/auth-fixtures.js';
import { InvitationInbox, NoticeInbox, TEST_ORIGIN, testEnv, testSecrets } from './support/test-app.js';
import {
  INVITATION_CONCURRENCY,
  INVITATION_RATE_MAX,
  INVITATION_RATE_WINDOW_MS,
  INVITATION_SENDER,
  InvitationService,
} from '../src/users/invitation/invitation.js';
import { InvitationProcessor } from '../src/users/invitation/invitation.processor.js';

// Compiled but not initialized, so no BullMQ worker starts consuming from the shared local Redis.
describe('Worker module', () => {
  let moduleRef: TestingModule;
  let owner: PrismaClient;
  const inbox = new NoticeInbox();
  const invitations = new InvitationInbox();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule.forRoot(testEnv(), testSecrets())] })
      .overrideProvider(SECURITY_NOTICE_SENDER)
      .useValue(inbox)
      .overrideProvider(INVITATION_SENDER)
      .useValue(invitations)
      .compile();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([moduleRef.close(), owner.$disconnect()]);
  });

  it('wires OTP delivery, security notices, and invitations', () => {
    expect(moduleRef.get(OtpDeliveryService)).toBeInstanceOf(OtpDeliveryService);
    expect(moduleRef.get(SecurityNoticeService)).toBeInstanceOf(SecurityNoticeService);
    expect(moduleRef.get(InvitationService)).toBeInstanceOf(InvitationService);
  });

  it('sends an invitation with the tenant sign-in link, and skips users who are no longer invited', async () => {
    const tenant = await seedTenant(owner);
    const invited = await seedUser(owner, tenant.id, { password: null, status: 'INVITED' });
    const active = await seedUser(owner, tenant.id);
    const service = moduleRef.get(InvitationService);
    await service.deliver({ tenantId: tenant.id, userId: invited.id });
    await service.deliver({ tenantId: tenant.id, userId: active.id });
    expect(invitations.sent).toEqual([
      {
        recipient: invited.email,
        message: {
          locale: 'en',
          tenantName: tenant.name,
          email: invited.email,
          signInUrl: `${TEST_ORIGIN}/t/${tenant.slug}/login`,
          expiresAt: null,
        },
      },
    ]);
  });

  it('sends invitations with limited concurrency and a rate limit', () => {
    // @nestjs/bullmq's WORKER_METADATA key; it is not exported from the package root.
    const options = Reflect.getMetadata('bullmq:worker_metadata', InvitationProcessor) as { concurrency: number; limiter: object };
    expect(options).toEqual({
      concurrency: INVITATION_CONCURRENCY,
      limiter: { max: INVITATION_RATE_MAX, duration: INVITATION_RATE_WINDOW_MS },
    });
    expect(INVITATION_CONCURRENCY).toBeLessThanOrEqual(10);
  });

  it('sends a security notice to the address and language stored for the user', async () => {
    const tenant = await seedTenant(owner);
    const user = await seedUser(owner, tenant.id);
    const occurredAt = new Date('2026-12-03T04:05:00Z');
    await moduleRef.get(SecurityNoticeService).deliver({
      tenantId: tenant.id,
      userId: user.id,
      kind: 'mfa_reset',
      occurredAt: occurredAt.toISOString(),
    });
    expect(inbox.sent).toEqual([{ recipient: user.email, message: { kind: 'mfa_reset', locale: 'en', occurredAt } }]);
  });
});
