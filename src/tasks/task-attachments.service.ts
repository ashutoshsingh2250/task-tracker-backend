import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { TaskAccessService } from './task-access.service.js';
import { TasksRepository } from './tasks.repository.js';
import { writeAudit } from '../audit/audit.repository.js';
import { Clock } from '../common/clock.js';
import { invalidField } from '../org/org-common.js';
import {
  AttachmentLimitError,
  AttachmentNotFoundError,
  TaskArchivedError,
} from './task-comments.errors.js';
import {
  MAX_ATTACHMENTS_PER_TASK,
  MAX_ATTACHMENT_BYTES,
} from './task-rules.js';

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
  private readonly logger = new Logger(TaskAttachmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: TasksRepository,
    private readonly tasks: TaskAccessService,
    private readonly clock: Clock,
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
        action: 'task.attachment.uploaded',
        entityType: 'Task',
        entityId: task.id,
        after: { attachmentId: id, fileName: input.fileName, sizeBytes: input.sizeBytes },
        meta,
      });
      return toView(row);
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
    uploadedById: row.uploadedById,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
