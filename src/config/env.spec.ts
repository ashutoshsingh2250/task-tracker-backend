import { describe, expect, it } from 'vitest';
import { InvalidEnvError, parseEnv } from './env.js';

const validEnv = {
  NODE_ENV: 'test',
  APP_BASE_URL: 'http://localhost:3000',
  PORT: '4000',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgresql://app_user@localhost:5432/tasktracker',
  REDIS_URL: 'redis://localhost:6379',
  SESSION_SECRET_FILE: '.secrets/session_secret',
  MFA_ENCRYPTION_KEY_FILE: '.secrets/mfa_encryption_key',
  SMTP_HOST: 'localhost',
  SMTP_PORT: '1025',
  SMTP_FROM: 'no-reply@example.com',
};

describe('parseEnv', () => {
  it('parses a valid environment and coerces the ports', () => {
    expect(parseEnv(validEnv)).toEqual({ ...validEnv, PORT: 4000, SMTP_PORT: 1025 });
  });

  it('names every invalid variable', () => {
    expect(() => parseEnv({ ...validEnv, PORT: undefined, REDIS_URL: 'not-a-url' })).toThrow(
      new InvalidEnvError(['PORT', 'REDIS_URL']),
    );
  });

  it('does not include values in the error message', () => {
    const secretValue = 'mysql://user:do-not-log@localhost/db';
    let message = '';
    try {
      parseEnv({ ...validEnv, DATABASE_URL: secretValue });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).not.toContain('do-not-log');
  });

  it('rejects a database URL that is not PostgreSQL', () => {
    expect(() => parseEnv({ ...validEnv, DATABASE_URL: 'mysql://localhost/db' })).toThrow(
      new InvalidEnvError(['DATABASE_URL']),
    );
  });

  it('requires https for APP_BASE_URL in production only', () => {
    expect(() => parseEnv({ ...validEnv, NODE_ENV: 'production' })).toThrow(new InvalidEnvError(['APP_BASE_URL']));
    expect(parseEnv({ ...validEnv, NODE_ENV: 'production', APP_BASE_URL: 'https://app.example.com' }).NODE_ENV).toBe(
      'production',
    );
  });

  it('treats empty optional SMTP credentials as unset, and needs both or neither', () => {
    expect(parseEnv({ ...validEnv, SMTP_USER_FILE: '', SMTP_PASS_FILE: '' }).SMTP_USER_FILE).toBeUndefined();
    expect(() => parseEnv({ ...validEnv, SMTP_USER_FILE: '/run/secrets/smtp_user' })).toThrow(
      new InvalidEnvError(['SMTP_PASS_FILE']),
    );
  });
});
