import { describe, expect, it } from 'vitest';
import { renderInvitation } from './invitation-messages.js';

const message = {
  tenantName: 'Example Works',
  email: 'new.person@example.test',
  signInUrl: 'https://app.example.com/t/example/login',
  expiresAt: new Date('2026-12-11T04:05:00Z'),
};

describe('renderInvitation', () => {
  it('explains the reset flow with the sign-in link, address, and expiry', () => {
    const { subject, text } = renderInvitation({ ...message, locale: 'en' });
    expect(subject).toBe('You are invited to Example Works on Task Tracker');
    expect(text).toContain('Open https://app.example.com/t/example/login');
    expect(text).toContain('"Forgot password"');
    expect(text).toContain('new.person@example.test');
    expect(text).toContain('2026-12-11 04:05 UTC');
  });

  it('writes Hindi for Hindi users and English for anything else', () => {
    expect(renderInvitation({ ...message, locale: 'hi' }).text).toContain('पासवर्ड भूल गए');
    expect(renderInvitation({ ...message, locale: 'fr' }).subject).toContain('You are invited');
  });

  it('leaves out the expiry when there is none', () => {
    expect(renderInvitation({ ...message, locale: 'en', expiresAt: null }).text).not.toContain('expires');
  });
});
