import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { Env } from './env.js';
import { InvalidSecretError, loadSecrets } from './secrets.js';

const dir = mkdtempSync(join(tmpdir(), 'tt-secrets-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, content: string): string {
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

function env(overrides: Partial<Env>): Env {
  return {
    SESSION_SECRET_FILE: file('session', `${randomBytes(32).toString('hex')}\n`),
    MFA_ENCRYPTION_KEY_FILE: file('mfa', `${randomBytes(32).toString('base64')}\n`),
    ...overrides,
  } as Env;
}

describe('loadSecrets', () => {
  it('reads the files and strips one trailing newline', () => {
    const secrets = loadSecrets(env({}));
    expect(secrets.sessionSecret.length).toBe(64);
    expect(secrets.mfaEncryptionKey.length).toBe(32);
    expect(secrets.smtpAuth).toBeUndefined();
  });

  it('rejects a short session secret, naming the variable only', () => {
    const content = 'too-short-secret-value';
    expect(() => loadSecrets(env({ SESSION_SECRET_FILE: file('short', content) }))).toThrow(InvalidSecretError);
    try {
      loadSecrets(env({ SESSION_SECRET_FILE: file('short', content) }));
    } catch (error) {
      expect((error as Error).message).toContain('SESSION_SECRET_FILE');
      expect((error as Error).message).not.toContain(content);
    }
  });

  it('rejects an MFA key that is not 32 bytes', () => {
    expect(() => loadSecrets(env({ MFA_ENCRYPTION_KEY_FILE: file('mfa16', randomBytes(16).toString('base64')) }))).toThrow(
      /MFA_ENCRYPTION_KEY_FILE/,
    );
  });

  it('rejects a missing file', () => {
    expect(() => loadSecrets(env({ SESSION_SECRET_FILE: join(dir, 'missing') }))).toThrow(/SESSION_SECRET_FILE/);
  });

  it('reads SMTP credentials when both files are set', () => {
    const secrets = loadSecrets(env({ SMTP_USER_FILE: file('user', 'mailer\n'), SMTP_PASS_FILE: file('pass', 'example-pass') }));
    expect(secrets.smtpAuth).toEqual({ user: 'mailer', pass: 'example-pass' });
  });

  it('reads the Web Push VAPID private key from its secret file', () => {
    expect(loadSecrets(env({})).webPushVapidPrivateKey).toBeUndefined();
    const secrets = loadSecrets(env({ WEB_PUSH_VAPID_PRIVATE_KEY_FILE: file('vapid', 'private-key-material') }));
    expect(secrets.webPushVapidPrivateKey).toBe('private-key-material');
  });

  it('reads the Web Push VAPID private key from its secret file', () => {
    expect(loadSecrets(env({})).webPushVapidPrivateKey).toBeUndefined();
    const secrets = loadSecrets(env({ WEB_PUSH_VAPID_PRIVATE_KEY_FILE: file('vapid', 'private-key-material') }));
    expect(secrets.webPushVapidPrivateKey).toBe('private-key-material');
  });

  it('reads S3 credentials when both files are set', () => {
    expect(loadSecrets(env({})).s3Credentials).toBeUndefined();
    const secrets = loadSecrets(env({ S3_ACCESS_KEY_FILE: file('s3a', 'example-access\n'), S3_SECRET_KEY_FILE: file('s3s', 'example-secret') }));
    expect(secrets.s3Credentials).toEqual({ accessKeyId: 'example-access', secretAccessKey: 'example-secret' });
  });
});
