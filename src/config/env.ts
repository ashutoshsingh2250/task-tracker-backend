import { existsSync } from 'node:fs';
import { z } from 'zod';
import { ACCURACY_THRESHOLD_LIMITS } from '../attendance/attendance-policy.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

/** Unset lines in .env arrive as empty strings. */
const emptyToUndefined = (value: unknown) => (value === '' ? undefined : value);
const optionalPath = z.preprocess(emptyToUndefined, z.string().min(1).optional());

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']),
    APP_BASE_URL: z.url({ protocol: /^https?$/ }),
    PORT: z.coerce.number().int().min(1).max(65535),
    LOG_LEVEL: z.enum(LOG_LEVELS),
    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),
    SESSION_SECRET_FILE: z.string().min(1),
    MFA_ENCRYPTION_KEY_FILE: z.string().min(1),
    SMTP_HOST: z.string().min(1),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535),
    SMTP_FROM: z.email(),
    SMTP_USER_FILE: optionalPath,
    SMTP_PASS_FILE: optionalPath,
    // Deployment defaults for the attendance policy (Section 13.6); tenants and sites override them.
    GEO_OUTSIDE_FENCE_DEFAULT: z.preprocess(emptyToUndefined, z.enum(['BLOCK', 'FLAG', 'ALLOW']).default('FLAG')),
    GEO_ACCURACY_THRESHOLD_M: z.preprocess(
      emptyToUndefined,
      z.coerce.number().int().min(ACCURACY_THRESHOLD_LIMITS.min).max(ACCURACY_THRESHOLD_LIMITS.max).default(100),
    ),
    // S3-compatible object storage for selfies. Optional as a group: without it, selfie uploads answer 503.
    S3_ENDPOINT: z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional()),
    // The endpoint browsers upload to, when it differs from the one the API reaches (for example inside Docker).
    S3_PUBLIC_ENDPOINT: z.preprocess(emptyToUndefined, z.url({ protocol: /^https?$/ }).optional()),
    S3_BUCKET: z.preprocess(emptyToUndefined, z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/).optional()),
    S3_REGION: z.preprocess(emptyToUndefined, z.string().regex(/^[a-z0-9-]{2,32}$/).default('us-east-1')),
    S3_ACCESS_KEY_FILE: optionalPath,
    S3_SECRET_KEY_FILE: optionalPath,
    OFFLINE_PUNCH_MAX_AGE_MS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).default(604800000)),
    // Optional Web Push (VAPID) configuration; all three values must be set together.
    WEB_PUSH_VAPID_PUBLIC_KEY: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
    WEB_PUSH_VAPID_PRIVATE_KEY_FILE: optionalPath,
    WEB_PUSH_VAPID_SUBJECT: z.preprocess(emptyToUndefined, z.string().min(1).optional()),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && new URL(env.APP_BASE_URL).protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', path: ['APP_BASE_URL'], message: 'Must use https in production' });
    }
    if (Boolean(env.SMTP_USER_FILE) !== Boolean(env.SMTP_PASS_FILE)) {
      const missing = env.SMTP_USER_FILE ? 'SMTP_PASS_FILE' : 'SMTP_USER_FILE';
      ctx.addIssue({ code: 'custom', path: [missing], message: 'Set both SMTP_USER_FILE and SMTP_PASS_FILE, or neither' });
    }
    const s3 = { S3_ENDPOINT: env.S3_ENDPOINT, S3_BUCKET: env.S3_BUCKET, S3_ACCESS_KEY_FILE: env.S3_ACCESS_KEY_FILE, S3_SECRET_KEY_FILE: env.S3_SECRET_KEY_FILE };
    const set = Object.values(s3).filter(Boolean).length;
    if (set > 0 && set < 4) {
      for (const [name, value] of Object.entries(s3)) {
        if (!value) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'Set S3_ENDPOINT, S3_BUCKET, S3_ACCESS_KEY_FILE, and S3_SECRET_KEY_FILE, or none' });
        }
      }
    }
    if (env.S3_PUBLIC_ENDPOINT && !env.S3_ENDPOINT) {
      ctx.addIssue({ code: 'custom', path: ['S3_PUBLIC_ENDPOINT'], message: 'Needs S3_ENDPOINT' });
    }
    const vapid = { WEB_PUSH_VAPID_PUBLIC_KEY: env.WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY_FILE: env.WEB_PUSH_VAPID_PRIVATE_KEY_FILE, WEB_PUSH_VAPID_SUBJECT: env.WEB_PUSH_VAPID_SUBJECT };
    const vapidSet = Object.values(vapid).filter(Boolean).length;
    if (vapidSet > 0 && vapidSet < 3) {
      for (const [name, value] of Object.entries(vapid)) {
        if (!value) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'Set WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY_FILE, and WEB_PUSH_VAPID_SUBJECT, or none' });
        }
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export class InvalidEnvError extends Error {
  constructor(readonly variables: string[]) {
    super(`Invalid environment configuration: ${variables.join(', ')}`);
    this.name = 'InvalidEnvError';
  }
}

/** Error messages name the invalid variables only, never their values. */
export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    const names = [...new Set(result.error.issues.map((issue) => issue.path.join('.')))];
    throw new InvalidEnvError(names);
  }
  return result.data;
}

export function loadEnv(): Env {
  if (process.env.NODE_ENV !== 'production' && existsSync('.env')) {
    process.loadEnvFile('.env');
  }
  return parseEnv(process.env);
}
