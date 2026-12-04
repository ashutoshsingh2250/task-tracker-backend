import type { ValidationError } from 'class-validator';

/** Problem type URIs (RFC 9457). They identify the problem; they are not meant to be dereferenced. */
export const PROBLEM_TYPE_PREFIX = 'urn:task-tracker:problem:';

export interface DomainErrorOptions {
  status: number;
  code: string;
  title: string;
  detail?: string;
  headers?: Record<string, string>;
  /** Extra Problem Details members (RFC 9457 Section 3.2). Must not clash with the standard members. */
  extensions?: Record<string, unknown>;
}

/** Base class for errors the API reports to clients. The global filter maps them to Problem Details. */
export class DomainError extends Error {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail?: string;
  readonly headers: Record<string, string>;
  readonly extensions: Record<string, unknown>;

  constructor(options: DomainErrorOptions) {
    super(options.title);
    this.name = new.target.name;
    this.status = options.status;
    this.code = options.code;
    this.title = options.title;
    this.detail = options.detail;
    this.headers = options.headers ?? {};
    this.extensions = options.extensions ?? {};
  }
}

export interface FieldError {
  field: string;
  messages: string[];
}

export class RequestValidationError extends DomainError {
  constructor(readonly errors: FieldError[]) {
    super({ status: 400, code: 'validation-failed', title: 'The request has invalid fields' });
  }
}

function collectFieldErrors(errors: ValidationError[], parent: string, into: FieldError[]): FieldError[] {
  for (const error of errors) {
    const field = parent ? `${parent}.${error.property}` : error.property;
    if (error.constraints) {
      into.push({ field, messages: Object.values(error.constraints) });
    }
    if (error.children?.length) {
      collectFieldErrors(error.children, field, into);
    }
  }
  return into;
}

/** ValidationPipe exceptionFactory: class-validator errors become errors[] in the Problem Details body. */
export function validationErrorFactory(errors: ValidationError[]): RequestValidationError {
  return new RequestValidationError(collectFieldErrors(errors, '', []));
}
