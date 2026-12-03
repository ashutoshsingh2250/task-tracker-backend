import nodemailer from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import { EmailSecurityNoticeSender } from './security-notice.js';

describe('EmailSecurityNoticeSender', () => {
  const occurredAt = new Date('2026-12-03T04:05:59Z');

  function sender() {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sendMail = vi.spyOn(transport, 'sendMail');
    return { sendMail, notice: new EmailSecurityNoticeSender(transport, 'no-reply@example.test') };
  }

  it('tells the user in English that MFA was turned off and when', async () => {
    const { sendMail, notice } = sender();
    await notice.send('user@example.test', { kind: 'mfa_reset', locale: 'en', occurredAt });
    const mail = sendMail.mock.calls[0][0];
    expect(mail).toMatchObject({
      to: 'user@example.test',
      from: { name: 'Task Tracker', address: 'no-reply@example.test' },
      subject: 'Two-step sign-in was turned off on your Task Tracker account',
    });
    expect(mail.text).toContain('2026-12-03 04:05 UTC');
    expect(mail.text).toContain('signed out on all devices');
    expect(mail.text).toContain('contact your administrator');
  });

  it('sends Hindi to Hindi users and English for unknown locales', async () => {
    const { sendMail, notice } = sender();
    await notice.send('user@example.test', { kind: 'mfa_reset', locale: 'hi', occurredAt });
    await notice.send('user@example.test', { kind: 'mfa_reset', locale: 'fr', occurredAt });
    expect(sendMail.mock.calls[0][0].subject).toBe('आपके Task Tracker खाते पर दो-चरणीय साइन-इन बंद कर दिया गया');
    expect(sendMail.mock.calls[0][0].text).toContain('2026-12-03 04:05 UTC');
    expect(sendMail.mock.calls[1][0].subject).toBe('Two-step sign-in was turned off on your Task Tracker account');
  });
});
