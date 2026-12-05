import { randomUUID } from 'node:crypto';
import type { App } from 'supertest/types.js';
import { localDate } from '../../src/common/timezone.js';
import type { PrismaClient, UserStatus } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { unitName } from './org-fixtures.js';
import { apiPost, bodyOf } from './test-app.js';

/**
 * Fictional users without a password, inserted in one statement, for tests that need many people. ACTIVE
 * users get an open active period from `activeFrom` (default now).
 */
export async function seedPlainUsers(
  owner: PrismaClient,
  tenantId: string,
  count: number,
  data: { siteId?: string | null; status?: UserStatus; activeFrom?: Date } = {},
): Promise<string[]> {
  const ids = Array.from({ length: count }, () => randomUUID());
  const status = data.status ?? 'ACTIVE';
  await runInTenant(owner, tenantId, async (tx) => {
    await tx.user.createMany({
      data: ids.map((id) => ({
        id,
        tenantId,
        email: `person-${id.slice(0, 13)}@example.test`,
        name: `Person ${id.slice(0, 8)}`,
        status,
        siteId: data.siteId ?? null,
      })),
    });
    if (status === 'ACTIVE') {
      await tx.userActivePeriod.createMany({ data: ids.map((userId) => ({ tenantId, userId, startedAt: data.activeFrom ?? new Date() })) });
    }
  });
  return ids;
}

/** A calendar date this many days from today in the tenant's timezone (the fixtures use Asia/Kolkata). */
export function daysFromToday(days: number, timezone = 'Asia/Kolkata'): string {
  const today = localDate(new Date(), timezone);
  const date = new Date(`${today}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export async function createShiftViaApi(server: App, cookie: string, body: Record<string, unknown> = {}): Promise<string> {
  const response = await apiPost(server, '/shifts')
    .set('Cookie', cookie)
    .send({ name: unitName('Shift'), startTime: '09:00', endTime: '18:00', breakMinutes: 60, workingDays: ['MON', 'TUE', 'WED', 'THU', 'FRI'], ...body });
  if (response.status !== 201) {
    throw new Error(`POST /shifts returned ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return bodyOf<{ id: string }>(response).id;
}

export async function createGeofenceViaApi(server: App, cookie: string, siteId: string, body: Record<string, unknown> = {}): Promise<string> {
  const response = await apiPost(server, `/sites/${siteId}/geofences`)
    .set('Cookie', cookie)
    .send({ name: unitName('Gate'), center: { lat: 18.5204, lng: 73.8567 }, ...body });
  if (response.status !== 201) {
    throw new Error(`POST /sites/${siteId}/geofences returned ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return bodyOf<{ id: string }>(response).id;
}
