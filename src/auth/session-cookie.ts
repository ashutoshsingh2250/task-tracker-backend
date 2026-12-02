import { Inject, Injectable } from '@nestjs/common';
import type { CookieOptions, Response } from 'express';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

/** Local development, which runs on plain http://localhost and so cannot set a Secure cookie. */
export const DEV_SESSION_COOKIE = 'tt_session';
/**
 * Everywhere else. Browsers accept a __Host- cookie only with Secure, Path=/, and no Domain, so it cannot be
 * set by a subdomain or over plain HTTP.
 */
export const SESSION_COOKIE = `__Host-${DEV_SESSION_COOKIE}`;

@Injectable()
export class SessionCookie {
  readonly secure: boolean;
  readonly name: string;

  constructor(@Inject(ENV) env: Env) {
    this.secure = env.NODE_ENV !== 'development';
    this.name = this.secure ? SESSION_COOKIE : DEV_SESSION_COOKIE;
  }

  set(response: Response, token: string, expiresAt: Date): void {
    response.cookie(this.name, token, { ...this.options(), expires: expiresAt });
  }

  clear(response: Response): void {
    response.clearCookie(this.name, this.options());
  }

  /** Only the name for this mode counts, so a plain tt_session cookie is ignored where __Host- is required. */
  read(cookieHeader: string | undefined): string | undefined {
    return readCookie(cookieHeader, this.name);
  }

  private options(): CookieOptions {
    return { httpOnly: true, sameSite: 'lax', secure: this.secure, path: '/' };
  }
}

/** Reads one cookie from the Cookie header without a parser dependency. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) {
    return undefined;
  }
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index > 0 && part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}
