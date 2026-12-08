import { readFileSync } from 'node:fs';
import type { Env } from './env.js';

export interface Secrets {
  /** Keys the HMACs of session tokens, OTPs, recovery codes, and rate-limit keys. */
  sessionSecret: Buffer;
  /** AES-256-GCM key for TOTP secrets. */
  mfaEncryptionKey: Buffer;
  smtpAuth?: { user: string; pass: string };
  /** Web Push VAPID private key. */
  webPushVapidPrivateKey?: string;
  s3Credentials?: { accessKeyId: string; secretAccessKey: string };
}

export const MIN_SESSION_SECRET_BYTES = 32;
export const MFA_ENCRYPTION_KEY_BYTES = 32;

/** Messages name the variable only, never the path's contents. */
export class InvalidSecretError extends Error {
  constructor(
    readonly variable: string,
    reason: string,
    options?: ErrorOptions,
  ) {
    super(`Invalid secret ${variable}: ${reason}`, options);
    this.name = 'InvalidSecretError';
  }
}

function readSecret(variable: string, path: string): string {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    throw new InvalidSecretError(variable, 'the file cannot be read', { cause: error });
  }
  const value = content.replace(/\r?\n$/, '');
  if (!value) {
    throw new InvalidSecretError(variable, 'the file is empty');
  }
  return value;
}

export function loadSecrets(env: Env): Secrets {
  const sessionSecret = Buffer.from(readSecret('SESSION_SECRET_FILE', env.SESSION_SECRET_FILE), 'utf8');
  if (sessionSecret.length < MIN_SESSION_SECRET_BYTES) {
    throw new InvalidSecretError('SESSION_SECRET_FILE', `must be at least ${MIN_SESSION_SECRET_BYTES} bytes`);
  }

  const mfaEncryptionKey = Buffer.from(readSecret('MFA_ENCRYPTION_KEY_FILE', env.MFA_ENCRYPTION_KEY_FILE), 'base64');
  if (mfaEncryptionKey.length !== MFA_ENCRYPTION_KEY_BYTES) {
    throw new InvalidSecretError('MFA_ENCRYPTION_KEY_FILE', `must hold ${MFA_ENCRYPTION_KEY_BYTES} bytes, base64-encoded`);
  }

  const smtpAuth =
    env.SMTP_USER_FILE && env.SMTP_PASS_FILE
      ? { user: readSecret('SMTP_USER_FILE', env.SMTP_USER_FILE), pass: readSecret('SMTP_PASS_FILE', env.SMTP_PASS_FILE) }
      : undefined;

  const webPushVapidPrivateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY_FILE
    ? readSecret('WEB_PUSH_VAPID_PRIVATE_KEY_FILE', env.WEB_PUSH_VAPID_PRIVATE_KEY_FILE)
    : undefined;

  const s3Credentials =
    env.S3_ACCESS_KEY_FILE && env.S3_SECRET_KEY_FILE
      ? {
          accessKeyId: readSecret('S3_ACCESS_KEY_FILE', env.S3_ACCESS_KEY_FILE),
          secretAccessKey: readSecret('S3_SECRET_KEY_FILE', env.S3_SECRET_KEY_FILE),
        }
      : undefined;

  return { sessionSecret, mfaEncryptionKey, smtpAuth, webPushVapidPrivateKey, s3Credentials };
}
