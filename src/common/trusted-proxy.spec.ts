import { describe, expect, it } from 'vitest';
import { isProxyAddress, trustProxyHop } from './trusted-proxy.js';

describe('trusted proxy', () => {
  it('treats loopback, private, and link-local peers as the proxy', () => {
    for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '10.1.2.3', '172.18.0.5', '192.168.1.1', '169.254.1.1', 'fd00::1', 'fe80::1']) {
      expect(isProxyAddress(address), address).toBe(true);
    }
  });

  it('treats public addresses as clients', () => {
    for (const address of ['198.18.0.1', '203.0.113.9', '8.8.8.8', '::ffff:8.8.8.8', '2001:db8::1', '172.32.0.1']) {
      expect(isProxyAddress(address), address).toBe(false);
    }
  });

  it('trusts only the first hop, and only when it is the proxy', () => {
    expect(trustProxyHop('172.18.0.5', 0)).toBe(true);
    expect(trustProxyHop('203.0.113.9', 0)).toBe(false);
    // A private address a client wrote into X-Forwarded-For is never a second trusted hop.
    expect(trustProxyHop('10.0.0.1', 1)).toBe(false);
  });
});
