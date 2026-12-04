import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { apiPost, createTestApp, TEST_ORIGIN, type TestApp } from '../support/test-app.js';
import { createUserViaApi, mailpitMessagesTo, userRow } from '../support/user-fixtures.js';

/** The whole path from invitation to first sign-in, with real email over SMTP to Mailpit. */
describe('Invitation flow through Mailpit', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let admin: Awaited<ReturnType<typeof seedSignedInUser>>;

  beforeAll(async () => {
    t = await createTestApp({ smtp: true });
    owner = ownerClient();
    tenant = await seedTenant(owner);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  it('emails the invitee how to set a password, and the forgot-password flow activates them', async () => {
    const email = `invitee-${randomUUID().slice(0, 8)}@example.test`;
    const user = await createUserViaApi(t.server, admin.cookie, { email, name: 'Fictional Invitee' });

    const [invitation] = await mailpitMessagesTo(email);
    expect(invitation.subject).toBe(`You are invited to ${tenant.name} on Task Tracker`);
    expect(invitation.text).toContain(`${TEST_ORIGIN}/t/${tenant.slug}/login`);
    expect(invitation.text).toContain('Forgot password');
    expect(invitation.text).toContain(`Enter this email address: ${email}`);
    expect(invitation.text).toMatch(/This invitation expires at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/);
    expect(invitation.text).not.toMatch(/\b\d{6}\b/);

    await apiPost(t.server, '/auth/password-reset/request').send({ tenantSlug: tenant.slug, identifier: email }).expect(202);
    const messages = await mailpitMessagesTo(email, 2);
    const codeMail = messages.find((m) => m.id !== invitation.id)!;
    const code = /\b(\d{6})\b/.exec(codeMail.text)?.[1];
    expect(code).toBeDefined();

    const password = 'a fictional first passphrase';
    await apiPost(t.server, '/auth/password-reset/confirm').send({ tenantSlug: tenant.slug, identifier: email, code, newPassword: password }).expect(204);
    await apiPost(t.server, '/auth/login').send({ tenantSlug: tenant.slug, identifier: email, password }).expect(200);
    const row = await userRow(owner, tenant.id, user.id);
    expect(row.status).toBe('ACTIVE');
    expect(row.invitationExpiresAt).toBeNull();
  });

  it('writes the invitation in Hindi for a Hindi-speaking invitee', async () => {
    const email = `invitee-hi-${randomUUID().slice(0, 8)}@example.test`;
    await createUserViaApi(t.server, admin.cookie, { email, locale: 'hi' });
    const [invitation] = await mailpitMessagesTo(email);
    expect(invitation.subject).toContain('आमंत्रित');
    expect(invitation.text).toContain(`${TEST_ORIGIN}/t/${tenant.slug}/login`);
  });
});
