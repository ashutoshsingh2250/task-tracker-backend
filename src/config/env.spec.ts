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
    expect(parseEnv(validEnv)).toEqual({
      ...validEnv,
      PORT: 4000,
      SMTP_PORT: 1025,
      GEO_OUTSIDE_FENCE_DEFAULT: 'FLAG',
      GEO_ACCURACY_THRESHOLD_M: 100,
      S3_REGION: 'us-east-1',
      OFFLINE_PUNCH_MAX_AGE_MS: 604800000,
      WEB_PUSH_VAPID_PUBLIC_KEY: undefined,
      WEB_PUSH_VAPID_PRIVATE_KEY_FILE: undefined,
      WEB_PUSH_VAPID_SUBJECT: undefined,
    });
  });

  it('takes the S3 settings as a group of four, or none', () => {
    const s3 = {
      S3_ENDPOINT: 'http://127.0.0.1:8333',
      S3_BUCKET: 'task-tracker-local',
      S3_ACCESS_KEY_FILE: '/run/secrets/s3_access_key',
      S3_SECRET_KEY_FILE: '/run/secrets/s3_secret_key',
    };
    expect(parseEnv({ ...validEnv, ...s3, S3_PUBLIC_ENDPOINT: '' })).toMatchObject({ ...s3, S3_REGION: 'us-east-1' });
    expect(parseEnv({ ...validEnv, S3_ENDPOINT: '', S3_BUCKET: '' }).S3_ENDPOINT).toBeUndefined();
    expect(() => parseEnv({ ...validEnv, S3_ENDPOINT: s3.S3_ENDPOINT, S3_BUCKET: s3.S3_BUCKET })).toThrow(
      new InvalidEnvError(['S3_ACCESS_KEY_FILE', 'S3_SECRET_KEY_FILE']),
    );
    expect(() => parseEnv({ ...validEnv, S3_PUBLIC_ENDPOINT: 'https://files.example.com' })).toThrow(new InvalidEnvError(['S3_PUBLIC_ENDPOINT']));
    expect(() => parseEnv({ ...validEnv, ...s3, S3_BUCKET: 'Not_A_Bucket' })).toThrow(new InvalidEnvError(['S3_BUCKET']));
  });

  it('reads the attendance defaults, treats empty as unset, and rejects unsafe values', () => {
    const env = parseEnv({ ...validEnv, GEO_OUTSIDE_FENCE_DEFAULT: 'BLOCK', GEO_ACCURACY_THRESHOLD_M: '50' });
    expect([env.GEO_OUTSIDE_FENCE_DEFAULT, env.GEO_ACCURACY_THRESHOLD_M]).toEqual(['BLOCK', 50]);
    const empty = parseEnv({ ...validEnv, GEO_OUTSIDE_FENCE_DEFAULT: '', GEO_ACCURACY_THRESHOLD_M: '' });
    expect([empty.GEO_OUTSIDE_FENCE_DEFAULT, empty.GEO_ACCURACY_THRESHOLD_M]).toEqual(['FLAG', 100]);
    expect(() => parseEnv({ ...validEnv, GEO_OUTSIDE_FENCE_DEFAULT: 'flag', GEO_ACCURACY_THRESHOLD_M: '1001' })).toThrow(
      new InvalidEnvError(['GEO_OUTSIDE_FENCE_DEFAULT', 'GEO_ACCURACY_THRESHOLD_M']),
    );
  });

  it('defaults and coerces the offline punch maximum age', () => {
    expect(parseEnv(validEnv).OFFLINE_PUNCH_MAX_AGE_MS).toBe(604800000);
    expect(parseEnv({ ...validEnv, OFFLINE_PUNCH_MAX_AGE_MS: '3600000' }).OFFLINE_PUNCH_MAX_AGE_MS).toBe(3600000);
    expect(parseEnv({ ...validEnv, OFFLINE_PUNCH_MAX_AGE_MS: '' }).OFFLINE_PUNCH_MAX_AGE_MS).toBe(604800000);
    expect(() => parseEnv({ ...validEnv, OFFLINE_PUNCH_MAX_AGE_MS: '0' })).toThrow(new InvalidEnvError(['OFFLINE_PUNCH_MAX_AGE_MS']));
  });

  it('requires all Web Push VAPID values together', () => {
    const vapid = {
      WEB_PUSH_VAPID_PUBLIC_KEY: 'public-key',
      WEB_PUSH_VAPID_PRIVATE_KEY_FILE: '/run/secrets/web_push_private_key',
      WEB_PUSH_VAPID_SUBJECT: 'mailto:admin@example.com',
    };
    expect(parseEnv({ ...validEnv, ...vapid })).toMatchObject(vapid);
    expect(parseEnv({ ...validEnv, WEB_PUSH_VAPID_PUBLIC_KEY: '', WEB_PUSH_VAPID_PRIVATE_KEY_FILE: '', WEB_PUSH_VAPID_SUBJECT: '' }).WEB_PUSH_VAPID_PUBLIC_KEY).toBeUndefined();
    expect(() => parseEnv({ ...validEnv, WEB_PUSH_VAPID_PUBLIC_KEY: vapid.WEB_PUSH_VAPID_PUBLIC_KEY })).toThrow(
      new InvalidEnvError(['WEB_PUSH_VAPID_PRIVATE_KEY_FILE', 'WEB_PUSH_VAPID_SUBJECT']),
    );
    expect(() => parseEnv({ ...validEnv, WEB_PUSH_VAPID_PUBLIC_KEY: vapid.WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY_FILE: vapid.WEB_PUSH_VAPID_PRIVATE_KEY_FILE })).toThrow(
      new InvalidEnvError(['WEB_PUSH_VAPID_SUBJECT']),
    );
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
