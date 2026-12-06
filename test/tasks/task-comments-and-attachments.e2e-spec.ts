import { afterAll, beforeAll, describe, expect, it, beforeEach } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { ownerClient } from '../database/helpers.js';
import { seedTenant } from '../support/auth-fixtures.js';
import { seedSignedInUser } from '../support/rbac-fixtures.js';
import { createTask, taskTitle, type TaskBody } from '../support/task-fixtures.js';
import { apiDelete, apiGet, apiPatch, apiPost, bodyOf, createTestApp, type TestApp } from '../support/test-app.js';

interface Person {
  id: string;
  cookie: string;
}

interface CommentBody {
  id: string;
  taskId: string;
  authorId: string | null;
  body: string;
  mentionedUserIds: string[];
}

interface AttachmentBody {
  id: string;
  taskId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  uploadUrl: string | null;
}

type CommentPage = { items: CommentBody[]; nextCursor: string | null };

describe('Task comments and attachments', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let otherTenant: Awaited<ReturnType<typeof seedTenant>>;
  let creator: Person;
  let commenter: Person;
  let otherUser: Person;

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    otherTenant = await seedTenant(owner);
    const seededCreator = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF', null);
    creator = { id: seededCreator.user.id, cookie: seededCreator.cookie };
    const seededCommenter = await seedSignedInUser(owner, t.server, tenant, 'EMPLOYEE', 'SELF', null);
    commenter = { id: seededCommenter.user.id, cookie: seededCommenter.cookie };
    const seededOtherUser = await seedSignedInUser(owner, t.server, otherTenant, 'EMPLOYEE', 'SELF', null);
    otherUser = { id: seededOtherUser.user.id, cookie: seededOtherUser.cookie };
  });

  afterAll(async () => {
    await Promise.all([t.close(), owner.$disconnect()]);
  });

  const post = (cookie: string, path: string, body: Record<string, unknown>) => apiPost(t.server, path).set('Cookie', cookie).send(body);
  const patch = (cookie: string, path: string, body: Record<string, unknown>) => apiPatch(t.server, path).set('Cookie', cookie).send(body);
  const del = (cookie: string, path: string) => apiDelete(t.server, path).set('Cookie', cookie);

  describe('comments', () => {
    let taskId: string;

    beforeEach(async () => {
      const task = await createTask(t.server, creator.cookie, { title: taskTitle('Comment task') });
      taskId = task.id;
    });

    it('creates a comment and lists it', async () => {
      const created = bodyOf<CommentBody>(await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'First comment' }).expect(201));
      expect(created).toMatchObject({ taskId, authorId: creator.id, body: 'First comment', mentionedUserIds: [], deletedAt: null });

      const list = bodyOf<CommentPage>(await apiGet(t.server, `/tasks/${taskId}/comments`).set('Cookie', creator.cookie).expect(200));
      expect(list.items).toHaveLength(1);
      expect(list.items[0]).toMatchObject({ id: created.id });
    });

    it('rejects an empty comment and trims whitespace', async () => {
      const response = await post(creator.cookie, `/tasks/${taskId}/comments`, { body: '   ' });
      expect(response.status).toBe(400);

      const created = bodyOf<CommentBody>(await post(creator.cookie, `/tasks/${taskId}/comments`, { body: '  padded  ' }).expect(201));
      expect(created.body).toBe('padded');
    });

    it('rejects invalid comment pagination parameters', async () => {
      await apiGet(t.server, `/tasks/${taskId}/comments?limit=0`).set('Cookie', creator.cookie).expect(400);
      await apiGet(t.server, `/tasks/${taskId}/comments?cursor=invalid`).set('Cookie', creator.cookie).expect(400);
    });

    it('resolves active same-tenant @[user-id] mentions', async () => {
      const created = bodyOf<CommentBody>(await post(creator.cookie, `/tasks/${taskId}/comments`, { body: `Please review @[${commenter.id}] and @[${otherUser.id}]` }).expect(201));
      expect(created.mentionedUserIds).toEqual([commenter.id]);
    });

    it('enforces the rolling comment cap under concurrent creation', async () => {
      const responses = await Promise.all(
        Array.from({ length: 11 }, (_, index) => post(creator.cookie, `/tasks/${taskId}/comments`, { body: `comment ${index}` })),
      );
      expect(responses.filter((response) => response.status === 201)).toHaveLength(10);
      expect(responses.filter((response) => response.status === 429)).toHaveLength(1);
    }, 30000);

    it('does not expose comments across tenants', async () => {
      await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'tenant-private' }).expect(201);
      await apiGet(t.server, `/tasks/${taskId}/comments`).set('Cookie', otherUser.cookie).expect(404);
    });

    it('rejects comments on archived tasks', async () => {
      const archiveResponse = await apiDelete(t.server, `/tasks/${taskId}?version=1`).set('Cookie', creator.cookie);
      expect(archiveResponse.status).toBe(200);
      expect(bodyOf<TaskBody>(archiveResponse).archivedAt).not.toBeNull();

      const response = await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'late' });
      expect(response.status).toBe(409);
    });

    it('allows the author to update and remove their comment', async () => {
      const created = bodyOf<CommentBody>(await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'original' }).expect(201));

      const updated = bodyOf<CommentBody>(await patch(creator.cookie, `/tasks/comments/${created.id}`, { body: 'edited' }).expect(200));
      expect(updated.body).toBe('edited');

      await del(creator.cookie, `/tasks/comments/${created.id}`).expect(204);

      const list = bodyOf<CommentPage>(await apiGet(t.server, `/tasks/${taskId}/comments`).set('Cookie', creator.cookie).expect(200));
      expect(list.items).toHaveLength(0);
    }, 30000);

    it('rejects updates and deletes from other users', async () => {
      const created = bodyOf<CommentBody>(await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'secret' }).expect(201));

      const update = await patch(commenter.cookie, `/tasks/comments/${created.id}`, { body: 'hacked' });
      expect(update.status).toBe(404);

      const remove = await del(commenter.cookie, `/tasks/comments/${created.id}`);
      expect(remove.status).toBe(404);
    });

    it('rejects comments that are too long', async () => {
      const response = await post(creator.cookie, `/tasks/${taskId}/comments`, { body: 'x'.repeat(5001) });
      expect(response.status).toBe(400);
    });
  });

  describe('attachments', () => {
    let taskId: string;

    beforeEach(async () => {
      const task = await createTask(t.server, creator.cookie, { title: taskTitle('Attachment task') });
      taskId = task.id;
    });

    it('registers and lists an attachment', async () => {
      const response = await post(creator.cookie, `/tasks/${taskId}/attachments/url`, { fileName: 'plan.pdf', contentType: 'application/pdf', sizeBytes: 1024 }).expect(201);
      expect(response.headers['cache-control']).toBe('no-store');
      const created = bodyOf<AttachmentBody>(response);

      expect(created.uploadUrl).toMatch(/^https:\/\/storage\.test\//);
      expect(created).toMatchObject({ taskId, fileName: 'plan.pdf', contentType: 'application/pdf', sizeBytes: 1024 });

      const list = bodyOf<AttachmentBody[]>(await apiGet(t.server, `/tasks/${taskId}/attachments`).set('Cookie', creator.cookie).expect(200));
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ id: created.id, fileName: 'plan.pdf', uploadUrl: null });
    });

    it('does not expose attachments across tenants', async () => {
      await post(creator.cookie, `/tasks/${taskId}/attachments/url`, { fileName: 'private.pdf', contentType: 'application/pdf', sizeBytes: 1024 }).expect(201);
      await apiGet(t.server, `/tasks/${taskId}/attachments`).set('Cookie', otherUser.cookie).expect(404);
    });

    it('rejects attachments on archived tasks', async () => {
      const archived = bodyOf<TaskBody>(await apiDelete(t.server, `/tasks/${taskId}?version=1`).set('Cookie', creator.cookie).expect(200));
      expect(archived.archivedAt).not.toBeNull();

      const response = await post(creator.cookie, `/tasks/${taskId}/attachments/url`, { fileName: 'late.pdf', contentType: 'application/pdf', sizeBytes: 1024 });
      expect(response.status).toBe(409);
    });

    it('removes an attachment', async () => {
      const created = bodyOf<AttachmentBody>(await post(creator.cookie, `/tasks/${taskId}/attachments/url`, { fileName: 'remove.pdf', contentType: 'application/pdf', sizeBytes: 512 }).expect(201));

      await del(creator.cookie, `/tasks/attachments/${created.id}`).expect(204);

      const list = bodyOf<AttachmentBody[]>(await apiGet(t.server, `/tasks/${taskId}/attachments`).set('Cookie', creator.cookie).expect(200));
      expect(list).toHaveLength(0);
    });

    it('rejects attachments that are too large', async () => {
      const response = await post(creator.cookie, `/tasks/${taskId}/attachments/url`, { fileName: 'big.pdf', contentType: 'application/pdf', sizeBytes: 26 * 1024 * 1024 });
      expect(response.status).toBe(400);
    });
  });
});
