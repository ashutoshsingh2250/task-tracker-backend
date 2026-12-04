import { randomUUID } from 'node:crypto';
import type { App } from 'supertest/types.js';
import { inject } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { IMPORT_COLUMNS } from '../../src/users/import/user-import.service.js';
import { apiPost, bodyOf } from './test-app.js';

/** A fictional new user for POST /users. */
export function newUserBody(overrides: Record<string, unknown> = {}) {
  const tag = randomUUID().slice(0, 8);
  return { email: `new-${tag}@example.test`, name: `New person ${tag}`, ...overrides };
}

export interface CreatedUser {
  id: string;
  email: string;
  status: string;
}

export async function createUserViaApi(server: App, cookie: string, overrides: Record<string, unknown> = {}): Promise<CreatedUser> {
  const response = await apiPost(server, '/users').set('Cookie', cookie).send(newUserBody(overrides));
  if (response.status !== 201) {
    throw new Error(`POST /users returned ${response.status}: ${JSON.stringify(response.body)}`);
  }
  return bodyOf<CreatedUser>(response);
}

/** The template header followed by rows, as a CSV file. Cells are written as given (no quoting). */
export function csvText(rows: string[][], header: readonly string[] = IMPORT_COLUMNS): string {
  return [header, ...rows].map((row) => row.join(',')).join('\r\n') + '\r\n';
}

/** One import row in template order, from named cells. */
export function csvRow(cells: Partial<Record<(typeof IMPORT_COLUMNS)[number], string>>): string[] {
  return IMPORT_COLUMNS.map((column) => cells[column] ?? '');
}

export function uploadCsv(
  server: App,
  path: string,
  cookie: string,
  content: string | Buffer,
  options: { planId?: string; contentType?: string; filename?: string } = {},
) {
  const req = apiPost(server, path)
    .set('Cookie', cookie)
    .attach('file', Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), {
      filename: options.filename ?? 'users.csv',
      contentType: options.contentType ?? 'text/csv',
    });
  return options.planId ? req.field('planId', options.planId) : req;
}

export function roleAssignmentsOf(owner: PrismaClient, tenantId: string, userId: string) {
  return runInTenant(owner, tenantId, (tx) =>
    tx.roleAssignment.findMany({ where: { userId }, select: { scope: true, scopeId: true, role: { select: { systemKey: true } } } }),
  );
}

export function userRow(owner: PrismaClient, tenantId: string, userId: string) {
  return runInTenant(owner, tenantId, (tx) => tx.user.findUniqueOrThrow({ where: { id: userId } }));
}

interface MailpitSummary {
  ID: string;
  To: { Address: string }[];
  Subject: string;
}

/** Messages Mailpit received for one address, newest first. Waits a little, since SMTP delivery is not instant. */
export async function mailpitMessagesTo(address: string, expected = 1): Promise<{ id: string; subject: string; text: string }[]> {
  const { apiUrl } = inject('mailpit');
  for (let attempt = 0; attempt < 30; attempt++) {
    const search = await fetch(new URL(`/api/v1/search?query=${encodeURIComponent(`to:"${address}"`)}`, apiUrl));
    const { messages } = (await search.json()) as { messages: MailpitSummary[] };
    if (messages.length >= expected) {
      return Promise.all(
        messages.map(async (message) => {
          const full = (await (await fetch(new URL(`/api/v1/message/${message.ID}`, apiUrl))).json()) as { Text: string };
          return { id: message.ID, subject: message.Subject, text: full.Text };
        }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Mailpit did not receive ${expected} message(s) for ${address}`);
}
