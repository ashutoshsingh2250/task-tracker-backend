import { describe, expect, it } from 'vitest';
import { isAllowedOrigin } from './origin.guard.js';

const APP = 'https://app.example.com';

describe('isAllowedOrigin', () => {
  it('allows safe methods from anywhere', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'get']) {
      expect(isAllowedOrigin(method, { origin: 'https://evil.example' }, APP)).toBe(true);
    }
  });

  it('allows a state-changing request with a matching Origin', () => {
    expect(isAllowedOrigin('POST', { origin: APP }, APP)).toBe(true);
  });

  it('rejects a state-changing request with another Origin, even if Referer matches', () => {
    expect(isAllowedOrigin('POST', { origin: 'https://evil.example', referer: `${APP}/t/acme/login` }, APP)).toBe(false);
    expect(isAllowedOrigin('DELETE', { origin: 'null' }, APP)).toBe(false);
  });

  it('falls back to Referer when Origin is missing', () => {
    expect(isAllowedOrigin('PATCH', { referer: `${APP}/t/acme/settings?tab=1` }, APP)).toBe(true);
    expect(isAllowedOrigin('PATCH', { referer: 'https://app.example.com.evil.example/' }, APP)).toBe(false);
  });

  it('rejects a state-changing request with neither header', () => {
    expect(isAllowedOrigin('POST', {}, APP)).toBe(false);
    expect(isAllowedOrigin('PUT', { referer: 'not a url' }, APP)).toBe(false);
  });

  it('compares scheme and port too', () => {
    expect(isAllowedOrigin('POST', { origin: 'http://app.example.com' }, APP)).toBe(false);
    expect(isAllowedOrigin('POST', { origin: 'https://app.example.com:8443' }, APP)).toBe(false);
  });
});
