import { DomainError, RequestValidationError } from '../common/problems.js';
import { PASSWORD_VIOLATION_MESSAGES, type PasswordViolation } from './password-policy.js';

/** One error for unknown tenant, unknown account, wrong password, locked, and inactive, so none is revealed. */
export class InvalidCredentialsError extends DomainError {
  constructor() {
    super({
      status: 401,
      code: 'invalid-credentials',
      title: 'Sign-in failed',
      detail: 'Check your organization, email or phone, and password, then try again.',
    });
  }
}

export class UnauthenticatedError extends DomainError {
  constructor() {
    super({ status: 401, code: 'unauthenticated', title: 'Sign in to continue' });
  }
}

export class MfaRequiredError extends DomainError {
  constructor() {
    super({
      status: 403,
      code: 'mfa-required',
      title: 'Verify your sign-in',
      detail: 'Enter the code from your authenticator app to continue.',
    });
  }
}

export class CrossOriginRequestError extends DomainError {
  constructor() {
    super({ status: 403, code: 'cross-origin-request', title: 'Request origin not allowed' });
  }
}

export class InvalidOtpError extends DomainError {
  constructor() {
    super({
      status: 400,
      code: 'invalid-otp',
      title: 'The code is not valid',
      detail: 'Check the code or request a new one. Codes expire after 10 minutes.',
    });
  }
}

export class InvalidMfaCodeError extends DomainError {
  constructor() {
    super({ status: 400, code: 'invalid-mfa-code', title: 'The code is not valid' });
  }
}

export class MfaStateError extends DomainError {
  constructor(detail: string) {
    super({ status: 409, code: 'mfa-state', title: 'MFA is not in the expected state', detail });
  }
}

export function passwordPolicyError(field: string, violations: PasswordViolation[]): RequestValidationError {
  return new RequestValidationError([{ field, messages: violations.map((v) => PASSWORD_VIOLATION_MESSAGES[v]) }]);
}
