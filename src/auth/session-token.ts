import { randomBytes } from 'node:crypto';

export const SESSION_TOKEN_RANDOM_BYTES = 32;

// <tenantId>.<32 random bytes, base64url without padding (43 characters)>. Tenant ids are lowercase UUIDs.
const TOKEN_PATTERN = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.[A-Za-z0-9_-]{43}$/;

export function createSessionToken(tenantId: string): string {
  return `${tenantId}.${randomBytes(SESSION_TOKEN_RANDOM_BYTES).toString('base64url')}`;
}

/**
 * Returns the tenant id the token names, or null if the token is malformed. The prefix only picks the tenant
 * to look in. The session is found by the hash of the whole token, so an edited prefix matches nothing.
 */
export function parseSessionToken(token: string | undefined): { tenantId: string } | null {
  const match = token ? TOKEN_PATTERN.exec(token) : null;
  return match ? { tenantId: match[1] } : null;
}
