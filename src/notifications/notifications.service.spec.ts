import { describe, expect, it, vi } from 'vitest';
import type { PrismaService, TenantTransaction } from '../prisma/prisma.service.js';
import type { AuthContext } from '../auth/auth-context.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { RequestValidationError } from '../common/problems.js';
import { NotificationsService } from './notifications.service.js';

const ctx = { tenantId: '6f1c2b0e-4d3a-4c1e-9b7a-2f8e5d6c4b3a', userId: '8b6fbc4a-16ec-4a1e-9a35-c68c82e88c33' } as AuthContext;

function serviceWith(tx: Record<string, unknown>, publicKey: string | null = null) {
  const prisma = {
    withTenant: vi.fn((_tenant: string, fn: (transaction: TenantTransaction) => unknown) => Promise.resolve(fn(tx as unknown as TenantTransaction))),
  } as unknown as PrismaService;
  return { service: new NotificationsService(prisma, publicKey), prisma };
}

describe('NotificationsService', () => {
  it('lists only caller in-app rows with stable cursor pagination', async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`, type: 'task_assigned', payload: {}, readAt: null, createdAt: new Date('2026-12-01T00:00:00.000Z') }));
    const findMany = vi.fn().mockResolvedValue(rows);
    const { service } = serviceWith({ notification: { findMany } });
    const page = await service.list(ctx);
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { userId: ctx.userId, channel: 'IN_APP' }, take: 51, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    expect(page.items).toHaveLength(50);
    expect(page.nextCursor).toBeTruthy();
    await service.list(ctx, page.nextCursor!);
    expect(findMany.mock.calls.at(-1)?.[0]).toHaveProperty('where.OR');
  });

  it('accepts only owned inbox notifications when marking read', async () => {
    const updateMany = vi.fn().mockResolvedValue({ count: 0 });
    const findFirst = vi.fn().mockResolvedValue(null);
    const { service } = serviceWith({ notification: { updateMany, findFirst } });
    const id = '00000000-0000-4000-8000-000000000001';
    await expect(service.markRead(ctx, id)).rejects.toBeInstanceOf(NotFoundError);
    expect(updateMany.mock.calls[0]?.[0]).toMatchObject({ where: { id, userId: ctx.userId, channel: 'IN_APP', readAt: null } });
    findFirst.mockResolvedValue({ id: 'notification-1' });
    await expect(service.markRead(ctx, id)).resolves.toBeUndefined();
  });

  it('validates preference updates and merges booleans with stored defaults', async () => {
    const findFirst = vi.fn().mockResolvedValue({ notificationPrefs: { email: false } });
    const update = vi.fn().mockResolvedValue(undefined);
    const { service } = serviceWith({ user: { findFirst, update } });
    await expect(service.updatePreferences(ctx, {})).rejects.toBeInstanceOf(RequestValidationError);
    await expect(service.updatePreferences(ctx, { push: false })).resolves.toEqual({ email: false, push: false });
    expect(update).toHaveBeenCalledWith({ where: { id: ctx.userId }, data: { notificationPrefs: { email: false, push: false } } });
    findFirst.mockResolvedValue(null);
    await expect(service.getPreferences(ctx)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('limits push subscription lifecycle to caller and refuses another account endpoint', async () => {
    const endpoint = 'https://push.example.test/send/abc';
    const findFirst = vi.fn().mockResolvedValue(null);
    const upsert = vi.fn().mockResolvedValue(undefined);
    const deleteMany = vi.fn().mockResolvedValue({ count: 1 });
    const { service } = serviceWith({ pushSubscription: { findFirst, upsert, deleteMany } }, 'public-key');
    expect(service.pushConfig()).toEqual({ enabled: true, publicKey: 'public-key' });
    await service.upsertPushSubscription(ctx, { endpoint, keys: { p256dh: 'p'.repeat(16), auth: 'a'.repeat(16) } });
    expect(upsert.mock.calls[0]?.[0]).toMatchObject({ where: { endpoint }, create: { tenantId: ctx.tenantId, userId: ctx.userId, endpoint } });
    findFirst.mockResolvedValue({ id: 'sub-1', tenantId: ctx.tenantId, userId: 'another-user' });
    await expect(service.upsertPushSubscription(ctx, { endpoint, keys: { p256dh: 'p', auth: 'a' } })).rejects.toBeInstanceOf(RequestValidationError);
    await service.removePushSubscription(ctx, endpoint);
    expect(deleteMany).toHaveBeenCalledWith({ where: { userId: ctx.userId, endpoint } });
  });

  it('reports failed attempts per delivery row', async () => {
    const findMany = vi.fn().mockResolvedValue([{ id: 'n1', userId: 'u1', type: 'task_assigned', channel: 'EMAIL', attempts: 4, lastError: 'DeliveryError', createdAt: new Date('2026-12-01T00:00:00.000Z') }]);
    const { service } = serviceWith({ notification: { findMany } });
    await expect(service.failures(ctx)).resolves.toEqual({ items: [{ id: 'n1', userId: 'u1', type: 'task_assigned', channel: 'EMAIL', attempts: 4, lastError: 'DeliveryError', createdAt: '2026-12-01T00:00:00.000Z' }] });
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({ where: { status: 'FAILED' }, take: 50 });
  });
});
