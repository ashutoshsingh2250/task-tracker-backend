import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { TaskAccessService } from './task-access.service.js';
import { TasksRepository } from './tasks.repository.js';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { invalidField } from '../org/org-common.js';
import {
  AttachmentLimitError,
  AttachmentNotFoundError,
  S3UnavailableError,
  TaskArchivedError,
} from './task-comments.errors.js';
import {
  MAX_ATTACHMENTS_PER_TASK,
  MAX_ATTACHMENT_BYTES,
} from './task-rules.js';
import { getS3Presigner, type PresignedUpload } from './s3-storage.js';
import { ENV, SECRETS } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';

export const ATTACHMENT_PRESIGNER = Symbol('ATTACHMENT_PRESIGNER');

export function provideAttachmentPresigner() {
  return {
    provide: ATTACHMENT_PRESIGNER,
    useFactory: (_env: Env, _secrets: Secrets) => getS3Presigner(_env, _secrets),
    inject: [ENV, SECRETS],
  };
}

export interface RegisterAttachmentInput {
  fileName: string;
  contentType: string;
  sizeBytes: number;
}

export interface AttachmentView {
  id: string;
  taskId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  objectKey: string;
  uploadUrl: string | null;
  uploadedById: string;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Task attachments (PROJECT_SPEC.md Section 8.4, deliverable 9b). Generates a storage key, records the
 * attachment, and returns the upload URL. Audit is recorded in the same transaction.
 */
@Injectable()
export class TaskAttachmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly clock: Clock,
    @Inject(ATTACHMENT_PRESIGNER) private readonly presigner: { available: boolean; presignUpload: (key: string, contentType: string, sizeBytes: number) => Promise<PresignedUpload> },
  ) {}

  register(user: AuthContext, access: Access, taskId: string, input: RegisterAttachmentInput, meta: RequestMeta): Promise<AttachmentView> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      const task = await this.tasks.visible(tx, access, taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      if (input.sizeBytes > MAX_ATTACHMENT_BYTES) {
        throw invalidField('sizeBytes', 'The file is too large.');
      }
      const count = await this.repo.countAttachments(tx, task.id);
      if (count >= MAX_ATTACHMENTS_PER_TASK) {
        throw new AttachmentLimitError(MAX_ATTACHMENTS_PER_TASK);
      }
      const now = this.clock.now();
      const id = randomUUID();
      const objectKey = attachmentKey(user.tenantId, task.id, id, input.fileName);
      const row = await this.repo.registerAttachment(tx, {
        id,
        tenantId: user.tenantId,
        taskId: task.id,
        uploadedById: user.userId,
        fileName: input.fileName,
        contentType: input.contentType,
        sizeBytes: input.sizeBytes,
        objectKey,
        createdAt: now,
      });
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'task.attachment.registered',
        entityType: 'Task',
        entityId: task.id,
        after: { attachmentId: id, fileName: input.fileName, sizeBytes: input.sizeBytes },
        meta,
      });
      if (!this.presigner.available) {
        throw new S3UnavailableError();
      }
      const { uploadUrl } = await this.presigner.presignUpload(objectKey, input.contentType, input.sizeBytes);
      return { ...toView(row), uploadUrl };
    });
  }

  list(user: AuthContext, access: Access, taskId: string): Promise<AttachmentView[]> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      await this.tasks.visible(tx, access, taskId);
      const rows = await this.repo.listAttachments(tx, taskId);
      return rows.map(toView);
    });
  }

  remove(user: AuthContext, access: Access, attachmentId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(user.tenantId, async (tx) => {
      const existing = await this.repo.findAttachment(tx, attachmentId);
      if (!existing) {
        throw new AttachmentNotFoundError();
      }
      const task = await this.tasks.visible(tx, access, existing.taskId);
      if (task.deletedAt !== null) {
        throw new TaskArchivedError();
      }
      await this.repo.removeAttachment(tx, attachmentId);
      await writeAudit(tx, {
        tenantId: user.tenantId,
        actorType: 'USER',
        actorId: user.userId,
        action: 'task.attachment.removed',
        entityType: 'Task',
        entityId: existing.taskId,
        after: { attachmentId: existing.id, fileName: existing.fileName },
        meta,
      });
    });
  }
}

function attachmentKey(tenantId: string, taskId: string, attachmentId: string, fileName: string): string {
  const base = fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
  return `tenants/${tenantId}/tasks/${taskId}/attachments/${attachmentId}/${base}`;
}

function toView(row: { id: string; taskId: string; fileName: string; contentType: string; sizeBytes: number; objectKey: string; uploadedById: string; deletedAt: Date | null; createdAt: Date; updatedAt: Date }): AttachmentView {
  return {
    id: row.id,
    taskId: row.taskId,
    fileName: row.fileName,
    contentType: row.contentType,
    sizeBytes: row.sizeBytes,
    objectKey: row.objectKey,
    uploadUrl: null,
    uploadedById: row.uploadedById,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
