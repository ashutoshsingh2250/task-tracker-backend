import { Test, type TestingModule } from '@nestjs/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SECURITY_NOTICE_SENDER, SecurityNoticeService } from '../src/auth/notice/security-notice.js';
import { OtpDeliveryService } from '../src/auth/otp/otp-delivery.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { WorkerModule } from '../src/worker.module.js';
import { ownerClient } from './database/helpers.js';
import { seedTenant, seedUser } from './support/auth-fixtures.js';
import { NoticeInbox, testEnv, testSecrets } from './support/test-app.js';

// Compiled but not initialized, so no BullMQ worker starts consuming from the shared local Redis.
describe('Worker module', () => {
  let moduleRef: TestingModule;
  let owner: PrismaClient;
  const inbox = new NoticeInbox();

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({ imports: [WorkerModule.forRoot(testEnv(), testSecrets())] })
      .overrideProvider(SECURITY_NOTICE_SENDER)
      .useValue(inbox)
      .compile();
    owner = ownerClient();
  });

  afterAll(async () => {
    await Promise.all([moduleRef.close(), owner.$disconnect()]);
  });

  it('wires OTP delivery and security notices', () => {
    expect(moduleRef.get(OtpDeliveryService)).toBeInstanceOf(OtpDeliveryService);
    expect(moduleRef.get(SecurityNoticeService)).toBeInstanceOf(SecurityNoticeService);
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
