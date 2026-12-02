export type LoginIdentifier = { email: string } | { phone: string };

const PHONE = /^\+?[0-9]{6,15}$/;
const PHONE_SEPARATORS = /[\s().-]/g;

/** Emails are compared lowercased. Phones keep digits and an optional leading +. */
export function normalizeIdentifier(raw: string): LoginIdentifier | null {
  const value = raw.trim();
  if (value.includes('@')) {
    return value.length <= 254 ? { email: value.toLowerCase() } : null;
  }
  const phone = value.replace(PHONE_SEPARATORS, '');
  return PHONE.test(phone) ? { phone } : null;
}

export function identifierKey(identifier: LoginIdentifier | null, raw: string): string {
  if (!identifier) {
    return `raw:${raw.trim().toLowerCase()}`;
  }
  return 'email' in identifier ? `email:${identifier.email}` : `phone:${identifier.phone}`;
}

const TENANT_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function normalizeSlug(raw: string): string | null {
  const slug = raw.trim().toLowerCase();
  return TENANT_SLUG.test(slug) ? slug : null;
}
