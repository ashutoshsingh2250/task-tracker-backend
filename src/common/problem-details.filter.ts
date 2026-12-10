import { type ArgumentsHost, Catch, type ExceptionFilter, HttpException, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';
import { DomainError, type FieldError, PROBLEM_TYPE_PREFIX, RequestValidationError } from './problems.js';
import { REQUEST_ID_HEADER } from './request-id.js';

export interface ProblemDetails {
  type: string;
  title: string;
  status: number;
  detail?: string;
  instance: string;
  errors?: FieldError[];
  requestId?: string;
  [extension: string]: unknown;
}

function detailOf(exception: HttpException, title: string): string | undefined {
  const response = exception.getResponse();
  const message = typeof response === 'string' ? response : (response as { message?: unknown }).message;
  return typeof message === 'string' && message !== title ? message : undefined;
}

/** Maps every error to RFC 9457 Problem Details. Unexpected errors are logged and reported without detail. */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  private readonly logger = new Logger(ProblemDetailsFilter.name);

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const requestId = response.getHeader(REQUEST_ID_HEADER);
    const base = {
      instance: request.originalUrl.split('?')[0],
      requestId: typeof requestId === 'string' ? requestId : undefined,
    };

    let problem: ProblemDetails;
    let headers: Record<string, string> = {};
    if (exception instanceof DomainError) {
      problem = {
        ...exception.extensions,
        type: `${PROBLEM_TYPE_PREFIX}${exception.code}`,
        title: exception.title,
        status: exception.status,
        detail: exception.detail,
        ...(exception instanceof RequestValidationError ? { errors: exception.errors } : {}),
        ...base,
      };
      headers = exception.headers;
    } else if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const title = STATUS_CODES[status] ?? 'Error';
      problem = { type: 'about:blank', title, status, detail: detailOf(exception, title), ...base };
    } else {
      this.logger.error(exception instanceof Error ? (exception.stack ?? exception.message) : String(exception));
      problem = { type: 'about:blank', title: STATUS_CODES[500] ?? 'Internal Server Error', status: 500, ...base };
    }

    for (const [name, value] of Object.entries(headers)) {
      response.setHeader(name, value);
    }
    response.status(problem.status).type('application/problem+json').send(JSON.stringify(problem));
  }
}
