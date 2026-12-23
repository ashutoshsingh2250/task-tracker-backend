import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNoContentResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import { MAX_SUBTASKS, MAX_TASKS_PER_DAY } from './task-rules.js';
import { TaskStatusesService } from './task-statuses.service.js';
import { TaskViewsService } from './task-views.service.js';
import { TaskWatchersService } from './task-watchers.service.js';
import {
  ActivityQueryDto,
  AddWatcherDto,
  ArchiveTaskQueryDto,
  BoardColumnQueryDto,
  BoardQueryDto,
  BoardResponse,
  CreateTaskDto,
  CreateTaskStatusDto,
  MoveTaskDto,
  MyTasksQueryDto,
  TaskActivityPageResponse,
  TaskChangeResponse,
  TaskListQueryDto,
  TaskPageResponse,
  TaskResponse,
  TaskStatusListQueryDto,
  TaskStatusResponse,
  TaskVersionDto,
  TaskWatcherPageResponse,
  UpdateTaskDto,
  UpdateTaskStatusDto,
} from './tasks.dto.js';
import { TasksService } from './tasks.service.js';

const VERSION_CONFLICT = 'task-version-conflict, with currentVersion, when the version is stale.';
const NOT_VISIBLE = 'No such task in your tenant, or you cannot see it.';

/** The board's columns (PROJECT_SPEC.md Section 8.4). */
@ApiTags('tasks')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('task-statuses')
export class TaskStatusesController {
  constructor(private readonly service: TaskStatusesService) {}

  @RequirePermission('tasks:read')
  @Get()
  @ApiOkResponse({ type: [TaskStatusResponse], description: 'Live statuses in position order; deactivated ones after them when asked.' })
  list(@CurrentUser() user: AuthContext, @Query() query: TaskStatusListQueryDto): Promise<TaskStatusResponse[]> {
    return this.service.list(user, query.includeInactive === 'true');
  }

  @RequirePermission('settings:write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: TaskStatusResponse })
  @ApiForbiddenResponse({ description: 'out-of-scope: needs settings:write at tenant scope.' })
  @ApiConflictResponse({ description: 'task-status-name-taken or task-status-limit-reached.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateTaskStatusDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskStatusResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('settings:write')
  @Patch(':statusId')
  @ApiOkResponse({ type: TaskStatusResponse })
  @ApiNotFoundResponse({ description: 'No such status in your tenant.' })
  @ApiConflictResponse({
    description: 'task-status-name-taken, task-status-inactive, task-status-in-use (category change with tasks), or task-status-category-required.',
  })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('statusId', uuidParam('statusId')) statusId: string,
    @Body() body: UpdateTaskStatusDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskStatusResponse> {
    return this.service.update(user, access, statusId, body, requestMeta(request, response));
  }

  @RequirePermission('settings:write')
  @Delete(':statusId')
  @ApiOkResponse({ type: TaskStatusResponse, description: 'Deactivated. Statuses are never deleted.' })
  @ApiNotFoundResponse({ description: 'No such status in your tenant.' })
  @ApiConflictResponse({
    description: 'task-status-in-use with taskCount and archivedTaskCount (move the tasks first), task-status-inactive, or task-status-category-required.',
  })
  deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('statusId', uuidParam('statusId')) statusId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskStatusResponse> {
    return this.service.deactivate(user, access, statusId, requestMeta(request, response));
  }
}

/** Tasks, subtasks, the board, watchers, and activity (PROJECT_SPEC.md Section 8.4; deliverable 9a). */
@ApiTags('tasks')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('tasks')
export class TasksController {
  constructor(
    private readonly tasks: TasksService,
    private readonly views: TaskViewsService,
    private readonly watchers: TaskWatchersService,
  ) {}

  @RequirePermission('tasks:write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: TaskChangeResponse, description: 'The creator and the assignee watch it.' })
  @ApiBadRequestResponse({ description: 'validation-failed, including an inactive assignee, an unknown status, or a parent that is archived, hidden, or a subtask.' })
  @ApiForbiddenResponse({ description: 'permission-denied or out-of-scope for an assignee other than yourself (tasks:assign covering them).' })
  @ApiConflictResponse({ description: `subtask-limit-reached: ${MAX_SUBTASKS} live subtasks per task.` })
  @ApiTooManyRequestsResponse({ description: `task-daily-limit: ${MAX_TASKS_PER_DAY} tasks already created today (your timezone), with Retry-After.` })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateTaskDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskChangeResponse> {
    return this.tasks.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Get()
  @ApiOkResponse({ type: TaskPageResponse, description: 'Tasks you can see, without descriptions.' })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: TaskListQueryDto): Promise<TaskPageResponse> {
    return this.views.list(user, access, query, false);
  }

  @RequirePermission('tasks:read')
  @Get('mine')
  @ApiOkResponse({ type: TaskPageResponse, description: 'Tasks assigned to you.' })
  listMine(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: MyTasksQueryDto): Promise<TaskPageResponse> {
    return this.views.list(user, access, query, true);
  }

  @RequirePermission('tasks:read')
  @Get('board')
  @ApiOkResponse({ type: BoardResponse })
  board(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: BoardQueryDto): Promise<BoardResponse> {
    return this.views.board(user, access, query);
  }

  @RequirePermission('tasks:read')
  @Get('board/:statusId')
  @ApiOkResponse({ type: TaskPageResponse, description: 'The next page of one column.' })
  @ApiNotFoundResponse({ description: 'No such status in your tenant.' })
  boardColumn(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('statusId', uuidParam('statusId')) statusId: string,
    @Query() query: BoardColumnQueryDto,
  ): Promise<TaskPageResponse> {
    return this.views.column(user, access, statusId, query);
  }

  @RequirePermission('tasks:read')
  @Get(':taskId')
  @ApiOkResponse({ type: TaskResponse })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  get(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Param('taskId', uuidParam('taskId')) taskId: string): Promise<TaskResponse> {
    return this.tasks.get(user, access, taskId);
  }

  @RequirePermission('tasks:write')
  @Patch(':taskId')
  @ApiHeader({ name: 'Idempotency-Key', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Reuse the same UUID for retries of one offline change.' })
  @ApiOkResponse({ type: TaskChangeResponse, description: 'warnings has open-subtasks when a parent was completed with subtasks still open.' })
  @ApiForbiddenResponse({ description: 'task-not-editable (not the creator or assignee), or permission-denied or out-of-scope for an assignee change.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  @ApiConflictResponse({ description: `${VERSION_CONFLICT} task-archived.` })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Body() body: UpdateTaskDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskChangeResponse> {
    return this.tasks.update(user, access, taskId, body, requestMeta(request, response), request.get('Idempotency-Key'));
  }

  @RequirePermission('tasks:write')
  @Post(':taskId/move')
  @ApiHeader({ name: 'Idempotency-Key', required: false, schema: { type: 'string', format: 'uuid' }, description: 'Reuse the same UUID for retries of one offline change.' })
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: TaskChangeResponse })
  @ApiForbiddenResponse({ description: 'task-not-editable.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  @ApiConflictResponse({ description: `${VERSION_CONFLICT} task-archived.` })
  move(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Body() body: MoveTaskDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskChangeResponse> {
    return this.tasks.move(user, access, taskId, body, requestMeta(request, response), request.get('Idempotency-Key'));
  }

  @RequirePermission('tasks:write')
  @Delete(':taskId')
  @ApiOkResponse({ type: TaskChangeResponse, description: 'Archived, with its live subtasks.' })
  @ApiForbiddenResponse({ description: 'task-not-editable.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  @ApiConflictResponse({ description: `${VERSION_CONFLICT} task-archived.` })
  archive(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Query() query: ArchiveTaskQueryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskChangeResponse> {
    return this.tasks.archive(user, access, taskId, Number(query.version), requestMeta(request, response));
  }

  @RequirePermission('tasks:write')
  @Post(':taskId/restore')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: TaskChangeResponse, description: 'Restored at the end of its column, with the subtasks archived with it.' })
  @ApiForbiddenResponse({ description: 'task-not-editable.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  @ApiConflictResponse({ description: `${VERSION_CONFLICT} task-not-archived, parent-task-archived, or subtask-limit-reached.` })
  restore(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Body() body: TaskVersionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TaskChangeResponse> {
    return this.tasks.restore(user, access, taskId, body.version, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Get(':taskId/activity')
  @ApiOkResponse({ type: TaskActivityPageResponse, description: 'Newest first. Text fields are named, never stored.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  activity(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Query() query: ActivityQueryDto,
  ): Promise<TaskActivityPageResponse> {
    return this.views.activity(user, access, taskId, query);
  }

  @RequirePermission('tasks:read')
  @Get(':taskId/watchers')
  @ApiOkResponse({ type: TaskWatcherPageResponse, description: 'By name.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  listWatchers(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Query() query: ActivityQueryDto,
  ): Promise<TaskWatcherPageResponse> {
    return this.watchers.list(user, access, taskId, query);
  }

  @RequirePermission('tasks:read')
  @Post(':taskId/watchers')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Watching (also when already watching).' })
  @ApiBadRequestResponse({ description: 'validation-failed: the user is not active.' })
  @ApiForbiddenResponse({ description: 'permission-denied or out-of-scope: someone else needs tasks:assign covering them.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  @ApiConflictResponse({ description: 'watcher-cannot-see-task, or task-archived.' })
  addWatcher(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Body() body: AddWatcherDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    return this.watchers.add(user, access, taskId, body.userId, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Delete(':taskId/watchers/:userId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Not watching (also when not watching before).' })
  @ApiForbiddenResponse({ description: 'permission-denied or out-of-scope: someone else needs tasks:assign covering them.' })
  @ApiNotFoundResponse({ description: NOT_VISIBLE })
  removeWatcher(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId', uuidParam('taskId')) taskId: string,
    @Param('userId', uuidParam('userId')) userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    return this.watchers.remove(user, access, taskId, userId, requestMeta(request, response));
  }
}
