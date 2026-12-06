import { describe, expect, it } from 'vitest';
import { parseEnv } from '../config/env.js';
import { getS3Presigner, S3UnavailableError } from './s3-storage.js';

const baseEnv = {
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

const secrets = { sessionSecret: Buffer.alloc(32), mfaEncryptionKey: Buffer.alloc(32), s3Credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret' } };

describe('getS3Presigner', () => {
  it('reports unavailable storage when S3 is not configured', async () => {
    const storage = getS3Presigner(parseEnv(baseEnv), { ...secrets, s3Credentials: undefined });
    expect(storage.available).toBe(false);
    await expect(storage.presignUpload('key', 'application/pdf', 1)).rejects.toBeInstanceOf(S3UnavailableError);
  });

  it('returns a short-lived presigned PUT URL with the requested content type', async () => {
    const env = parseEnv({
      ...baseEnv,
      S3_ENDPOINT: 'http://localhost:8333',
      S3_PUBLIC_ENDPOINT: 'https://files.example.test',
      S3_BUCKET: 'task-attachments',
      S3_ACCESS_KEY_FILE: '.secrets/s3_access_key',
      S3_SECRET_KEY_FILE: '.secrets/s3_secret_key',
    });
    const storage = getS3Presigner(env, secrets);
    const key = 'tenants/00000000-0000-4000-8000-000000000001/tasks/00000000-0000-4000-8000-000000000002/attachments/00000000-0000-4000-8000-000000000003/plan.pdf';
    const result = await storage.presignUpload(key, 'application/pdf', 1024);
    const url = new URL(result.uploadUrl);

    expect(storage.available).toBe(true);
    expect(result.objectKey).toBe(key);
    expect(url.origin).toBe('https://files.example.test');
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]+$/);
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-type');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('content-length');
  });
});
