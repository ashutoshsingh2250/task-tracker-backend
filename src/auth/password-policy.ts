export const PASSWORD_MIN_LENGTH = 12;
export const PASSWORD_MAX_LENGTH = 128;

export type PasswordViolation = 'too-short' | 'too-long' | 'equals-email';

export const PASSWORD_VIOLATION_MESSAGES: Record<PasswordViolation, string> = {
  'too-short': `Use at least ${PASSWORD_MIN_LENGTH} characters.`,
  'too-long': `Use at most ${PASSWORD_MAX_LENGTH} characters.`,
  'equals-email': 'Use a password that is different from your email address.',
};

/** Length counts Unicode code points, so an emoji or a Devanagari letter counts as one character. */
export function checkPassword(password: string, email?: string | null): PasswordViolation[] {
  const violations: PasswordViolation[] = [];
  const length = [...password].length;
  if (length < PASSWORD_MIN_LENGTH) {
    violations.push('too-short');
  }
  if (length > PASSWORD_MAX_LENGTH) {
    violations.push('too-long');
  }
  if (email && password.trim().toLowerCase() === email.trim().toLowerCase()) {
    violations.push('equals-email');
  }
  return violations;
}
