import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../auth/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RequestValidationError } from '../common/problems.js';
import { validatePushEndpoint } from './notification-delivery.js';
import { NotFoundError } from '../rbac/rbac.errors.js';

const PAGE_SIZE = 50;
type Preferences = { email?: boolean; push?: boolean };

function preferences(value: unknown): Preferences {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {};
  const record = value as Record<string, unknown>;
  return {
    ...(typeof record.email === 'boolean' ? { email: record.email } : {}),
    ...(typeof record.push === 'boolean' ? { push: record.push } : {}),
  };
}

function parseCursor(cursor: string): { createdAt: Date; id: string } {
  try {
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { createdAt?: unknown; id?: unknown };
    if (typeof decoded.createdAt === 'string' && typeof decoded.id === 'string' && /^[0-9a-f-]{36}$/i.test(decoded.id)) {
      const createdAt = new Date(decoded.createdAt);
      if (Number.isFinite(createdAt.getTime()) && createdAt.toISOString() === decoded.createdAt) return { createdAt, id: decoded.id };
    }
  } catch {
    // Return a validation problem below.
  }
  throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
}

export interface NotificationView {
  id: string;
  type: string;
  payload: unknown;
  readAt: string | null;
  createdAt: string;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  userAgent?: string;
}

@Injectable()
export class NotificationsService {
  constructor(private readonly prisma: PrismaService, private readonly vapidPublicKey: string | null = null) {}

  pushConfig(): { enabled: boolean; publicKey: string | null } {
    return { enabled: this.vapidPublicKey !== null, publicKey: this.vapidPublicKey };
  }

  async list(ctx: AuthContext, cursor?: string): Promise<{ items: NotificationView[]; nextCursor: string | null }> {
    const after = cursor === undefined ? null : parseCursor(cursor);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await tx.notification.findMany({
        where: { userId: ctx.userId, channel: 'IN_APP', ...(after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {}) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: PAGE_SIZE + 1,
        select: { id: true, type: true, payload: true, readAt: true, createdAt: true },
      });
      const more = rows.length > PAGE_SIZE;
      const page = more ? rows.slice(0, PAGE_SIZE) : rows;
      return {
        items: page.map((row) => ({ id: row.id, type: row.type, payload: row.payload, readAt: row.readAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString() })),
        nextCursor: more ? Buffer.from(JSON.stringify({ createdAt: page[page.length - 1].createdAt.toISOString(), id: page[page.length - 1].id })).toString('base64url') : null,
      };
    });
  }

  async markRead(ctx: AuthContext, id: string): Promise<void> {
    const result = await this.prisma.withTenant(ctx.tenantId, (tx) => tx.notification.updateMany({
      where: { id, userId: ctx.userId, channel: 'IN_APP', readAt: null },
      data: { readAt: new Date() },
    }));
    if (result.count === 0) {
      const exists = await this.prisma.withTenant(ctx.tenantId, (tx) => tx.notification.findFirst({ where: { id, userId: ctx.userId, channel: 'IN_APP' }, select: { id: true } }));
      if (!exists) throw new NotFoundError('Notification');
    }
  }

  async getPreferences(ctx: AuthContext): Promise<Preferences> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const user = await tx.user.findFirst({ where: { id: ctx.userId }, select: { notificationPrefs: true } });
      if (!user) throw new NotFoundError('User');
      return preferences(user.notificationPrefs);
    });
  }

  async updatePreferences(ctx: AuthContext, input: Preferences): Promise<Preferences> {
    if (Object.keys(input).length === 0 || Object.keys(input).some((key) => key !== 'email' && key !== 'push')) {
      throw new RequestValidationError([{ field: 'preferences', messages: ['Set email and/or push to a boolean.'] }]);
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const user = await tx.user.findFirst({ where: { id: ctx.userId }, select: { notificationPrefs: true } });
      if (!user) throw new NotFoundError('User');
      const next = { ...preferences(user.notificationPrefs), ...input };
      await tx.user.update({ where: { id: ctx.userId }, data: { notificationPrefs: next } });
      return next;
    });
  }

  async upsertPushSubscription(ctx: AuthContext, input: PushSubscriptionInput): Promise<void> {
    if (!this.vapidPublicKey) throw new RequestValidationError([{ field: 'endpoint', messages: ['Web Push is not configured.'] }]);
    const endpoint = validatePushEndpoint(input.endpoint);
    await this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const existing = await tx.pushSubscription.findFirst({ where: { endpoint }, select: { id: true, tenantId: true, userId: true } });
      if (existing && (existing.tenantId !== ctx.tenantId || existing.userId !== ctx.userId)) throw new RequestValidationError([{ field: 'endpoint', messages: ['This push endpoint is registered to another account.'] }]);
      await tx.pushSubscription.upsert({
        where: { endpoint },
        create: { tenantId: ctx.tenantId, userId: ctx.userId, endpoint, p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: input.userAgent },
        update: { p256dh: input.keys.p256dh, auth: input.keys.auth, userAgent: input.userAgent },
      });
    });
  }

  async removePushSubscription(ctx: AuthContext, endpoint: string): Promise<void> {
    await this.prisma.withTenant(ctx.tenantId, (tx) => tx.pushSubscription.deleteMany({ where: { userId: ctx.userId, endpoint } }));
  }

  async failures(ctx: AuthContext): Promise<{ items: Array<{ id: string; userId: string; type: string; channel: string; attempts: number; lastError: string | null; createdAt: string }> }> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await tx.notification.findMany({
        where: { status: 'FAILED', channel: { in: ['EMAIL', 'PUSH'] } },
        orderBy: { updatedAt: 'desc' },
        take: PAGE_SIZE,
        select: { id: true, userId: true, type: true, channel: true, attempts: true, lastError: true, createdAt: true },
      });
      return { items: rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() })) };
    });
  }
}
