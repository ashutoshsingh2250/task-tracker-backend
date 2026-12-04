import { type FieldError, RequestValidationError } from '../common/problems.js';
import { isIanaTimezone } from '../common/timezone.js';

export const NAME_MAX_LENGTH = 200;
export const EMAIL_MAX_LENGTH = 254;
export const EMPLOYEE_CODE_MAX_LENGTH = 50;
export const LOCALES = ['en', 'hi'] as const;
export type Locale = (typeof LOCALES)[number];

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** E.164: a plus, a country code that does not start with 0, and at most 15 digits in all. */
const E164 = /^\+[1-9]\d{6,14}$/;
/** Starts with a letter or digit, so a code can never read as a spreadsheet formula. */
const EMPLOYEE_CODE = /^[\p{L}\p{N}][\p{L}\p{N}._/-]*$/u;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

/** A message for the field, or the cleaned value. */
export type FieldResult<T> = { ok: true; value: T } | { ok: false; message: string };

/** Collects field results; throws one 400 with every invalid field. */
export class FieldCollector {
  private readonly errors: FieldError[] = [];

  take<T>(field: string, result: FieldResult<T>): T {
    if (!result.ok) {
      this.errors.push({ field, messages: [result.message] });
      return undefined as T;
    }
    return result.value;
  }

  throwIfAny(): void {
    if (this.errors.length > 0) {
      throw new RequestValidationError(this.errors);
    }
  }
}

const ok = <T>(value: T): FieldResult<T> => ({ ok: true, value });
const fail = <T>(message: string): FieldResult<T> => ({ ok: false, message });

/** Emails are stored lowercased and compared that way, so they are unique per tenant regardless of case. */
export function cleanEmail(raw: string): FieldResult<string> {
  const email = raw.trim().toLowerCase();
  if (email.length === 0) {
    return fail('Enter an email address.');
  }
  if (email.length > EMAIL_MAX_LENGTH || !EMAIL.test(email)) {
    return fail('Enter a valid email address, like name@example.com.');
  }
  return ok(email);
}

export function cleanPersonName(raw: string): FieldResult<string> {
  const name = raw.trim();
  if (name.length === 0) {
    return fail('Enter a name.');
  }
  if (name.length > NAME_MAX_LENGTH) {
    return fail(`Use at most ${NAME_MAX_LENGTH} characters.`);
  }
  if (CONTROL_CHARACTERS.test(name)) {
    return fail('Remove line breaks and control characters.');
  }
  return ok(name);
}

/** Empty means none. */
export function cleanEmployeeCode(raw: string | null | undefined): FieldResult<string | null> {
  const code = (raw ?? '').trim();
  if (code.length === 0) {
    return ok(null);
  }
  if (code.length > EMPLOYEE_CODE_MAX_LENGTH || !EMPLOYEE_CODE.test(code)) {
    return fail(`Use up to ${EMPLOYEE_CODE_MAX_LENGTH} letters, digits, dots, dashes, slashes, or underscores, starting with a letter or digit.`);
  }
  return ok(code);
}

/** Empty means none. Spaces, dots, dashes, and brackets are removed first, so "+91 98765 43210" is accepted. */
export function cleanPhone(raw: string | null | undefined): FieldResult<string | null> {
  const trimmed = (raw ?? '').trim();
  if (trimmed.length === 0) {
    return ok(null);
  }
  const phone = trimmed.replace(/[\s().-]/g, '');
  if (!E164.test(phone)) {
    return fail('Enter the number in international format, like +919876543210.');
  }
  return ok(phone);
}

/** Empty means the default, English. */
export function cleanLocale(raw: string | null | undefined): FieldResult<Locale> {
  const locale = (raw ?? '').trim().toLowerCase();
  if (locale.length === 0) {
    return ok('en');
  }
  return (LOCALES as readonly string[]).includes(locale) ? ok(locale as Locale) : fail('Use en or hi.');
}

/** Empty means none: the user's site timezone applies. */
export function cleanTimezone(raw: string | null | undefined): FieldResult<string | null> {
  const timezone = (raw ?? '').trim();
  if (timezone.length === 0) {
    return ok(null);
  }
  return isIanaTimezone(timezone) ? ok(timezone) : fail('Use an IANA timezone, like Asia/Kolkata.');
}
