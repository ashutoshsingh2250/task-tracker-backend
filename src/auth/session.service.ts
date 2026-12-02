import { Injectable } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { RequestMeta } from './auth-context.js';
import { AuthRepository } from './auth.repository.js';
import { KeyedHasher } from './keyed-hash.js';
import { resolveSessionPolicy, sessionState } from './session-policy.js';
import { createSessionToken, parseSessionToken } from './session-token.js';

/** lastSeenAt is written at most this often, so a busy session does not write on every request. */
const TOUCH_INTERVAL_MS = 60_000;

export interface CreatedSession {
  sessionId: string;
  token: string;
  expiresAt: Date;
  revokedSessionIds: string[];
}

export interface AuthenticatedSession {
  sessionId: string;
  tenantId: string;
  userId: string;
  expiresAt: Date;
  mfaPending: boolean;
}

@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AuthRepository,
    private readonly hasher: KeyedHasher,
    private readonly clock: Clock,
  ) {}

  /**
   * Creates a session inside the caller's transaction and revokes the oldest sessions over the tenant's limit.
   * The caller locks the user row first (it updates it), so concurrent logins for one user are serialized.
   */
  async create(
    tx: TenantTransaction,
    input: { tenantId: string; userId: string; settings: Prisma.JsonValue; mfaVerified: boolean; meta: RequestMeta },
  ): Promise<CreatedSession> {
    const policy = resolveSessionPolicy(input.settings);
    const now = this.clock.now();
    const token = createSessionToken(input.tenantId);
    const session = await this.repo.createSession(tx, {
      tenantId: input.tenantId,
      userId: input.userId,
      tokenHash: this.hasher.hash('session', token),
      ip: input.meta.ip,
      userAgent: input.meta.userAgent,
      mfaVerifiedAt: input.mfaVerified ? now : null,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + policy.absoluteHours * 3_600_000),
    });

    const active = await this.repo.activeSessionIds(tx, input.userId, now);
    const revokedSessionIds = active.slice(policy.maxConcurrent).map((s) => s.id);
    if (revokedSessionIds.length > 0) {
      await this.repo.revokeSessions(tx, { id: { in: revokedSessionIds } }, now);
    }
    return { sessionId: session.id, token, expiresAt: session.expiresAt, revokedSessionIds };
  }

  /** Null for a malformed, unknown, revoked, expired, or idle token, or an inactive user or tenant. */
  async authenticate(token: string | undefined): Promise<AuthenticatedSession | null> {
    const parsed = parseSessionToken(token);
    if (!parsed || !token) {
      return null;
    }
    const tokenHash = this.hasher.hash('session', token);
    return this.prisma.withTenant(parsed.tenantId, async (tx) => {
      const session = await this.repo.findSessionByTokenHash(tx, tokenHash);
      if (!session) {
        return null;
      }
      const now = this.clock.now();
      const policy = resolveSessionPolicy(session.tenant.settings);
      if (sessionState(session, policy, now) !== 'active') {
        return null;
      }
      if (session.user.status !== 'ACTIVE' || session.user.lockedAt || session.tenant.status !== 'ACTIVE') {
        return null;
      }
      if (now.getTime() - session.lastSeenAt.getTime() >= TOUCH_INTERVAL_MS) {
        await this.repo.updateSession(tx, session.id, { lastSeenAt: now });
      }
      return {
        sessionId: session.id,
        tenantId: session.tenantId,
        userId: session.userId,
        expiresAt: session.expiresAt,
        mfaPending: session.user.mfaEnabledAt !== null && session.mfaVerifiedAt === null,
      };
    });
  }
}
