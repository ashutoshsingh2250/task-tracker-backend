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

/**
 * Tasks core (PROJECT_SPEC.md Section 8.4; deliverable 9a): statuses, tasks and subtasks, board order,
 * watchers, and activity. Comments, attachments, recurrence, and reminders come in 9b and 9c.
 */
@Module({
  imports: [AuthModule, RbacModule],
  controllers: [TaskStatusesController, TasksController, TaskCommentsController, TaskAttachmentsController],
  providers: [
    TasksRepository,
    TaskAccessService,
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
