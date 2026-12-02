import { z } from 'zod';

export interface SessionPolicy {
  idleMinutes: number;
  absoluteHours: number;
  maxConcurrent: number;
}

/** PROJECT_SPEC.md Section 8.1 defaults. A tenant can override them in settings.session. */
export const DEFAULT_SESSION_POLICY: SessionPolicy = { idleMinutes: 30, absoluteHours: 12, maxConcurrent: 5 };

const overridesSchema = z
  .object({
    idleMinutes: z.number().int().min(5).max(24 * 60),
    absoluteHours: z.number().int().min(1).max(30 * 24),
    maxConcurrent: z.number().int().min(1).max(50),
  })
  .partial();

/** Reads settings.session. A missing or invalid override falls back to the default for that value. */
export function resolveSessionPolicy(settings: unknown): SessionPolicy {
  const raw = (settings as { session?: unknown } | null)?.session;
  if (typeof raw !== 'object' || raw === null) {
    return DEFAULT_SESSION_POLICY;
  }
  const policy = { ...DEFAULT_SESSION_POLICY };
  for (const key of Object.keys(DEFAULT_SESSION_POLICY) as (keyof SessionPolicy)[]) {
    const parsed = overridesSchema.shape[key].safeParse((raw as Record<string, unknown>)[key]);
    if (parsed.success && parsed.data !== undefined) {
      policy[key] = parsed.data;
    }
  }
  return policy;
}

export type SessionState = 'active' | 'revoked' | 'expired' | 'idle';

export function sessionState(
  session: { revokedAt: Date | null; expiresAt: Date; lastSeenAt: Date },
  policy: SessionPolicy,
  now: Date,
): SessionState {
  if (session.revokedAt) {
    return 'revoked';
  }
  if (session.expiresAt.getTime() <= now.getTime()) {
    return 'expired';
  }
  if (session.lastSeenAt.getTime() + policy.idleMinutes * 60_000 <= now.getTime()) {
    return 'idle';
  }
  return 'active';
}
