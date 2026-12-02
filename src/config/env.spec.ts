import { describe, expect, it } from 'vitest';
import { InvalidEnvError, parseEnv } from './env.js';

const validEnv = {
  NODE_ENV: 'test',
  PORT: '4000',
  LOG_LEVEL: 'info',
  DATABASE_URL: 'postgresql://app_user@localhost:5432/tasktracker',
  REDIS_URL: 'redis://localhost:6379',
};

describe('parseEnv', () => {
  it('parses a valid environment and coerces the port', () => {
    expect(parseEnv(validEnv)).toEqual({ ...validEnv, PORT: 4000 });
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
});
