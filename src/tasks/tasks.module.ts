import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { TaskAccessService } from './task-access.service.js';
import { TaskStatusesService } from './task-statuses.service.js';
import { TaskViewsService } from './task-views.service.js';
import { TaskWatchersService } from './task-watchers.service.js';
import { TaskCommentsService } from './task-comments.service.js';
import { TaskAttachmentsService, provideAttachmentPresigner } from './task-attachments.service.js';
import { TaskCommentsController } from './task-comments.controller.js';
import { TaskAttachmentsController } from './task-comments.controller.js';
import { TaskStatusesController, TasksController } from './tasks.controller.js';
import { TasksRepository } from './tasks.repository.js';
import { TasksService } from './tasks.service.js';
import { NotificationDispatchService, NotificationEventService } from '../notifications/notification-delivery.js';
import { EMAIL_NOTIFICATION_QUEUE, PUSH_NOTIFICATION_QUEUE } from '../notifications/notification-delivery.js';
import type { Queue } from 'bullmq';
import type { DeliveryJob } from '../notifications/notification-delivery.js';

/**
 * Tasks core (PROJECT_SPEC.md Section 8.4; deliverable 9a): statuses, tasks and subtasks, board order,
 * watchers, and activity. Comments, attachments, recurrence, and reminders come in 9b and 9c.
 */
@Module({
  imports: [AuthModule, RbacModule, BullModule.registerQueue({ name: EMAIL_NOTIFICATION_QUEUE }, { name: PUSH_NOTIFICATION_QUEUE })],
  controllers: [TaskStatusesController, TasksController, TaskCommentsController, TaskAttachmentsController],
  providers: [
    TasksRepository,
    TaskAccessService,
    { provide: NotificationDispatchService, inject: [getQueueToken(EMAIL_NOTIFICATION_QUEUE), getQueueToken(PUSH_NOTIFICATION_QUEUE)], useFactory: (email: Queue<DeliveryJob>, push: Queue<DeliveryJob>) => new NotificationDispatchService(email, push) },
    NotificationEventService,
    TaskStatusesService,
    TasksService,
    TaskViewsService,
    TaskWatchersService,
    TaskCommentsService,
    TaskAttachmentsService,
    provideAttachmentPresigner(),
  ],
})
export class TasksModule {}
