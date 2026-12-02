import nodemailer from 'nodemailer';
import { describe, expect, it, vi } from 'vitest';
import { EmailOtpSender } from './email-otp-sender.js';

describe('EmailOtpSender', () => {
  function sender() {
    const transport = nodemailer.createTransport({ jsonTransport: true });
    const sendMail = vi.spyOn(transport, 'sendMail');
    return { sendMail, otp: new EmailOtpSender(transport, 'no-reply@example.test') };
  }

  it('sends the code in English by default', async () => {
    const { sendMail, otp } = sender();
    await otp.send('user@example.test', { purpose: 'PASSWORD_RESET', code: '042917', locale: 'en', expiresInMinutes: 10 });
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail).toMatchObject({
      to: 'user@example.test',
      from: { name: 'Task Tracker', address: 'no-reply@example.test' },
      subject: 'Your Task Tracker password reset code',
    });
    expect(mail.text).toContain('042917');
    expect(mail.text).toContain('10 minutes');
  });

  it('sends the code in Hindi for Hindi users', async () => {
    const { sendMail, otp } = sender();
    await otp.send('user@example.test', { purpose: 'PASSWORD_RESET', code: '042917', locale: 'hi', expiresInMinutes: 10 });
    const mail = sendMail.mock.calls[0][0];
    expect(mail.subject).toBe('आपका Task Tracker पासवर्ड रीसेट कोड');
    expect(mail.text).toContain('042917');
  });

  it('keeps the code out of the subject line', async () => {
    const { sendMail, otp } = sender();
    await otp.send('user@example.test', { purpose: 'PASSWORD_RESET', code: '042917', locale: 'en', expiresInMinutes: 10 });
    expect(sendMail.mock.calls[0][0].subject).not.toContain('042917');
  });
});
