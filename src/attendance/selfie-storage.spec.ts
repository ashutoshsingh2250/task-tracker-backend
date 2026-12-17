import { describe, expect, it } from 'vitest';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import { createSelfieStorage, isSelfieKeyOf, S3SelfieStorage, selfieKeyPrefix, UnconfiguredSelfieStorage } from './selfie-storage.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const OBJECT = '44444444-4444-4444-8444-444444444444';

describe('selfie keys', () => {
  it('belong to one tenant and user, and name a JPEG object', () => {
    const key = `${selfieKeyPrefix(TENANT, USER)}${OBJECT}.jpg`;
    expect(key).toBe(`tenants/${TENANT}/selfies/${USER}/${OBJECT}.jpg`);
    expect(isSelfieKeyOf(key, TENANT, USER)).toBe(true);
    expect(isSelfieKeyOf(key, TENANT, OTHER)).toBe(false);
    expect(isSelfieKeyOf(key, OTHER, USER)).toBe(false);
    expect(isSelfieKeyOf(`${selfieKeyPrefix(TENANT, USER)}${OBJECT}.png`, TENANT, USER)).toBe(false);
    expect(isSelfieKeyOf(`${selfieKeyPrefix(TENANT, USER)}../${OBJECT}.jpg`, TENANT, USER)).toBe(false);
    expect(isSelfieKeyOf(`${selfieKeyPrefix(TENANT, USER)}${OBJECT}/${OBJECT}.jpg`, TENANT, USER)).toBe(false);
  });
});

describe('createSelfieStorage', () => {
  const credentials = { accessKeyId: 'example-access', secretAccessKey: 'example-secret' };
  const env = (overrides: Partial<Env>) => ({ S3_REGION: 'us-east-1', ...overrides }) as Env;

  it('is unavailable without the S3 settings, and rejects every call', async () => {
    const storage = createSelfieStorage(env({}), {} as Secrets);
    expect(storage).toBeInstanceOf(UnconfiguredSelfieStorage);
    expect(storage.available).toBe(false);
    await expect(storage.presignUpload('key')).rejects.toThrow(/not configured/);
    await expect(storage.head('key')).rejects.toThrow(/not configured/);
    await expect(storage.presignView('key')).rejects.toThrow(/not configured/);
  });

  it('presigns a 60-second GET of the key on the public endpoint, for viewing', async () => {
    const storage = createSelfieStorage(
      env({ S3_ENDPOINT: 'http://seaweedfs:8333', S3_PUBLIC_ENDPOINT: 'https://files.example.test', S3_BUCKET: 'task-tracker-selfies' }),
      { s3Credentials: credentials } as Secrets,
    );
    const key = `${selfieKeyPrefix(TENANT, USER)}${OBJECT}.jpg`;
    const url = new URL(await storage.presignView(key));
    expect(`${url.origin}${url.pathname}`).toBe(`https://files.example.test/task-tracker-selfies/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('60');
    expect(url.searchParams.get('x-id')).toBe('GetObject');
    expect(url.toString()).not.toContain('example-secret');
  });

  it('presigns a short-lived JPEG PUT on the public endpoint, path style', async () => {
    const storage = createSelfieStorage(
      env({ S3_ENDPOINT: 'http://seaweedfs:8333', S3_PUBLIC_ENDPOINT: 'https://files.example.test', S3_BUCKET: 'task-tracker-selfies' }),
      { s3Credentials: credentials } as Secrets,
    );
    expect(storage).toBeInstanceOf(S3SelfieStorage);
    const key = `${selfieKeyPrefix(TENANT, USER)}${OBJECT}.jpg`;
    const url = new URL(await storage.presignUpload(key));
    expect(`${url.origin}${url.pathname}`).toBe(`https://files.example.test/task-tracker-selfies/${key}`);
    expect(url.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toContain('host');
    expect(url.searchParams.get('X-Amz-Credential')).toMatch(/^example-access\/\d{8}\/us-east-1\/s3\/aws4_request$/);
    expect(url.searchParams.has('x-amz-checksum-crc32')).toBe(false);
    expect(url.searchParams.has('x-amz-sdk-checksum-algorithm')).toBe(false);
    expect(url.toString()).not.toContain('example-secret');
  });
});
