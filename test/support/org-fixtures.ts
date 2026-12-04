import { randomUUID } from 'node:crypto';
import type { App } from 'supertest/types.js';
import { apiGet, apiPost, bodyOf } from './test-app.js';

export const problemType = (code: string) => `urn:task-tracker:problem:${code}`;

export type OrgCollection = 'legal-entities' | 'sites' | 'departments' | 'teams';

/** A fictional unit name that does not clash across tests sharing a tenant. */
export function unitName(prefix: string): string {
  return `${prefix} ${randomUUID().slice(0, 8)}`;
}

/** Creates a unit through the API (needs org:write at tenant scope) and returns its id. */
export async function createUnit(server: App, cookie: string, collection: OrgCollection, body: Record<string, unknown>): Promise<string> {
  const defaults: Record<OrgCollection, Record<string, unknown>> = {
    'legal-entities': { name: unitName('Entity') },
    sites: { name: unitName('Site'), timezone: 'Asia/Kolkata' },
    departments: { name: unitName('Department') },
    teams: { name: unitName('Team') },
  };
  const response = await apiPost(server, `/${collection}`).set('Cookie', cookie).send({ ...defaults[collection], ...body });
  if (response.status !== 201) {
    throw new Error(`POST /${collection} returned ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return bodyOf<{ id: string }>(response).id;
}

/** Every item of a paginated list, following nextCursor. */
export async function listAll<T>(server: App, cookie: string, path: string, limit = 100): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  do {
    const separator = path.includes('?') ? '&' : '?';
    const query: string = `${separator}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const page: { items: T[]; nextCursor: string | null } = bodyOf<{ items: T[]; nextCursor: string | null }>(await apiGet(server, `${path}${query}`).set('Cookie', cookie).expect(200));
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}
