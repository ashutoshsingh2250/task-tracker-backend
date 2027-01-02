import { ApiProperty, ApiPropertyOptional, OmitType } from '@nestjs/swagger';
import { IsIn, IsInt, IsISO8601, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import {
  DESCRIPTION_MAX_LENGTH,
  MAX_ACTIVE_STATUSES,
  SEARCH_MAX_LENGTH,
  STATUS_CATEGORIES,
  STATUS_NAME_MAX_LENGTH,
  TASK_PRIORITIES,
  type TaskPriorityValue,
  TITLE_MAX_LENGTH,
} from './task-rules.js';

type CategoryValue = (typeof STATUS_CATEGORIES)[number];

export const TASK_SORTS = ['createdAt', '-createdAt', 'dueAt', '-dueAt', 'priority', '-priority'] as const;
export type TaskSortValue = (typeof TASK_SORTS)[number];
export const ARCHIVED_FILTERS = ['exclude', 'include', 'only'] as const;
export const ACTIVITY_TYPES = ['CREATED', 'UPDATED', 'STATUS_CHANGED', 'ASSIGNED', 'MOVED', 'ARCHIVED', 'RESTORED', 'WATCHER_CHANGED', 'COMMENTED'] as const;
const BOOLEAN_STRINGS = ['true', 'false'] as const;
type BooleanString = (typeof BOOLEAN_STRINGS)[number];

/** Optional; null is allowed and clears the value. */
const nullable = ValidateIf((_object, value) => value !== null && value !== undefined);
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
const OFFSET_MESSAGE = 'Include the offset, for example +05:30 or Z.';

function Instant(): PropertyDecorator {
  return (target, property) => {
    IsISO8601({ strict: true, strictSeparator: true })(target, property);
    Matches(OFFSET, { message: OFFSET_MESSAGE })(target, property);
  };
}

function Version(): PropertyDecorator {
  return (target, property) => {
    IsInt()(target, property);
    Min(1)(target, property);
    Max(2_147_483_647)(target, property);
  };
}

// ---------------------------------------------------------------- statuses

export class TaskStatusListQueryDto {
  @ApiPropertyOptional({ enum: BOOLEAN_STRINGS, default: 'false', description: 'Also list deactivated statuses, after the live ones.' })
  @IsOptional()
  @IsIn(BOOLEAN_STRINGS)
  includeInactive?: BooleanString;
}

export class CreateTaskStatusDto {
  @ApiProperty({ maxLength: STATUS_NAME_MAX_LENGTH, example: 'Blocked', description: 'Plain text, unique among live statuses (ignoring case).' })
  @IsString()
  @MaxLength(STATUS_NAME_MAX_LENGTH * 4)
  name: string;

  @ApiProperty({ enum: STATUS_CATEGORIES })
  @IsIn(STATUS_CATEGORIES)
  category: CategoryValue;

  @ApiPropertyOptional({ minimum: 0, maximum: MAX_ACTIVE_STATUSES - 1, description: 'Board position from 0. Defaults to the end; later statuses move along.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_ACTIVE_STATUSES - 1)
  position?: number;
}

export class UpdateTaskStatusDto {
  @ApiPropertyOptional({ maxLength: STATUS_NAME_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(STATUS_NAME_MAX_LENGTH * 4)
  name?: string;

  @ApiPropertyOptional({ enum: STATUS_CATEGORIES, description: 'Only while no task, archived ones included, uses the status.' })
  @IsOptional()
  @IsIn(STATUS_CATEGORIES)
  category?: CategoryValue;

  @ApiPropertyOptional({ minimum: 0, maximum: MAX_ACTIVE_STATUSES - 1, description: 'Board position from 0; the other statuses move along.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_ACTIVE_STATUSES - 1)
  position?: number;
}

export class TaskStatusResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ description: 'Plain text.' })
  name: string;

  @ApiProperty({ enum: STATUS_CATEGORIES })
  category: CategoryValue;

  @ApiProperty({ description: 'Board position from 0 among live statuses.' })
  position: number;

  @ApiProperty({ description: 'False once deactivated.' })
  active: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

// ---------------------------------------------------------------- task writes

export class CreateTaskDto {
  @ApiProperty({ maxLength: TITLE_MAX_LENGTH, example: 'Restock aisle 4', description: 'Plain text on one line. Clients must not render it as HTML.' })
  @IsString()
  @MaxLength(TITLE_MAX_LENGTH * 4)
  title: string;

  @ApiPropertyOptional({ maxLength: DESCRIPTION_MAX_LENGTH, nullable: true, type: String, description: 'Plain text, stored as given. Never render as HTML.' })
  @IsOptional()
  @IsString()
  @MaxLength(DESCRIPTION_MAX_LENGTH * 4)
  description?: string | null;

  @ApiPropertyOptional({ enum: TASK_PRIORITIES, default: 'MEDIUM' })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: TaskPriorityValue;

  @ApiPropertyOptional({ format: 'uuid', description: 'A live status. Defaults to the first TODO status.' })
  @IsOptional()
  @IsUUID()
  statusId?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Someone other than yourself needs tasks:assign covering them. Must be active.' })
  @nullable
  @IsUUID()
  assigneeId?: string | null;

  @ApiPropertyOptional({ example: '2026-12-08T09:00:00+05:30', nullable: true, type: String })
  @nullable
  @Instant()
  startAt?: string | null;

  @ApiPropertyOptional({ example: '2026-12-09T18:00:00+05:30', nullable: true, type: String, description: 'Not before startAt.' })
  @nullable
  @Instant()
  dueAt?: string | null;

  @ApiPropertyOptional({ format: 'uuid', description: 'Makes this a subtask of a live, top-level task you can see. Set only on create.' })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({ maxLength: 200, description: 'An RFC 5545 RRULE. Supported: DAILY, WEEKLY, MONTHLY; optional INTERVAL; weekly BYDAY; monthly BYMONTHDAY 1-28; COUNT or UNTIL.' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  recurrenceRule?: string | null;
}

export class UpdateTaskDto {
  @ApiProperty({ description: 'The version you read. A stale one returns 409 with the current version.' })
  @Version()
  version: number;

  @ApiPropertyOptional({ maxLength: TITLE_MAX_LENGTH })
  @IsOptional()
  @IsString()
  @MaxLength(TITLE_MAX_LENGTH * 4)
  title?: string;

  @ApiPropertyOptional({ maxLength: DESCRIPTION_MAX_LENGTH, nullable: true, type: String })
  @IsOptional()
  @IsString()
  @MaxLength(DESCRIPTION_MAX_LENGTH * 4)
  description?: string | null;

  @ApiPropertyOptional({ enum: TASK_PRIORITIES })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: TaskPriorityValue;

  @ApiPropertyOptional({ format: 'uuid', description: 'A live status. The task goes to the end of its column.' })
  @IsOptional()
  @IsUUID()
  statusId?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Any change needs tasks:assign covering the new assignee.' })
  @nullable
  @IsUUID()
  assigneeId?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  @nullable
  @Instant()
  startAt?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  @nullable
  @Instant()
  dueAt?: string | null;

  @ApiPropertyOptional({ maxLength: 200, nullable: true, type: String, description: 'An RFC 5545 RRULE. Null removes recurrence from the series.' })
  @nullable
  @IsString()
  @MaxLength(200)
  recurrenceRule?: string | null;
}

export class MoveTaskDto {
  @ApiProperty({ description: 'The version you read.' })
  @Version()
  version: number;

  @ApiProperty({ format: 'uuid', description: 'The target status (column). May be the current one.' })
  @IsUUID()
  statusId: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'The live task in the target column to place it after. Null or absent: the top.' })
  @nullable
  @IsUUID()
  afterTaskId?: string | null;
}

export class TaskVersionDto {
  @ApiProperty({ description: 'The version you read.' })
  @Version()
  version: number;
}

export class ArchiveTaskQueryDto {
  @ApiProperty({ example: '3', description: 'The version you read.' })
  @Matches(/^[1-9]\d{0,9}$/, { message: 'Use the task version, a whole number from 1.' })
  version: string;
}

export class AddWatcherDto {
  @ApiProperty({ format: 'uuid', description: 'Yourself, or (with tasks:assign covering them) another active user who can see the task.' })
  @IsUUID()
  userId: string;
}

// ---------------------------------------------------------------- task reads

class TaskFilterQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  assigneeId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  creatorId?: string;

  @ApiPropertyOptional({ enum: TASK_PRIORITIES })
  @IsOptional()
  @IsIn(TASK_PRIORITIES)
  priority?: TaskPriorityValue;

  @ApiPropertyOptional({ enum: BOOLEAN_STRINGS, description: 'true: subtasks only; false: top-level tasks only.' })
  @IsOptional()
  @IsIn(BOOLEAN_STRINGS)
  hasParent?: BooleanString;

  @ApiPropertyOptional({ enum: BOOLEAN_STRINGS, description: 'Tasks you watch (true) or do not (false).' })
  @IsOptional()
  @IsIn(BOOLEAN_STRINGS)
  watching?: BooleanString;

  @ApiPropertyOptional({ maxLength: SEARCH_MAX_LENGTH, description: 'Title contains this text, ignoring case. % and _ match themselves.' })
  @IsOptional()
  @IsString()
  @MaxLength(SEARCH_MAX_LENGTH)
  q?: string;

  @ApiPropertyOptional({ enum: ARCHIVED_FILTERS, default: 'exclude' })
  @IsOptional()
  @IsIn(ARCHIVED_FILTERS)
  archived?: (typeof ARCHIVED_FILTERS)[number];
}

export class TaskListQueryDto extends TaskFilterQueryDto {
  @ApiPropertyOptional({ description: 'Page size, 1 to 100.', default: 50, example: '50' })
  @IsOptional()
  @Matches(/^(?:[1-9]\d?|100)$/, { message: 'Must be a whole number from 1 to 100.' })
  limit?: string;

  @ApiPropertyOptional({ description: 'The nextCursor of the previous page, with the same filters and sort.' })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  statusId?: string;

  @ApiPropertyOptional({ enum: STATUS_CATEGORIES })
  @IsOptional()
  @IsIn(STATUS_CATEGORIES)
  category?: CategoryValue;

  @ApiPropertyOptional({ example: '2026-12-01T00:00:00+05:30', description: 'Due at or after.' })
  @IsOptional()
  @Instant()
  dueFrom?: string;

  @ApiPropertyOptional({ example: '2026-12-31T23:59:59+05:30', description: 'Due at or before.' })
  @IsOptional()
  @Instant()
  dueTo?: string;

  @ApiPropertyOptional({ enum: BOOLEAN_STRINGS, description: 'Overdue: due in the past and not in a DONE status.' })
  @IsOptional()
  @IsIn(BOOLEAN_STRINGS)
  overdue?: BooleanString;

  @ApiPropertyOptional({ format: 'uuid', description: 'Subtasks of this task.' })
  @IsOptional()
  @IsUUID()
  parentId?: string;

  @ApiPropertyOptional({ enum: TASK_SORTS, default: '-createdAt', description: 'A leading - sorts descending. Unset due dates come last. Ties break on id.' })
  @IsOptional()
  @IsIn(TASK_SORTS)
  sort?: TaskSortValue;
}

/** The caller's assigned tasks: the list without the assignee filter. */
export class MyTasksQueryDto extends OmitType(TaskListQueryDto, ['assigneeId'] as const) {}

export class BoardQueryDto extends TaskFilterQueryDto {
  @ApiPropertyOptional({ description: 'Tasks per column, 1 to 100.', default: 20, example: '20' })
  @IsOptional()
  @Matches(/^(?:[1-9]\d?|100)$/, { message: 'Must be a whole number from 1 to 100.' })
  limit?: string;
}

export class BoardColumnQueryDto extends BoardQueryDto {
  @ApiPropertyOptional({ description: "The column's nextCursor, with the same filters." })
  @IsOptional()
  @IsString()
  @MaxLength(400)
  cursor?: string;
}

export class ActivityQueryDto extends PageQueryDto {}

export class TaskStatusRefResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ enum: STATUS_CATEGORIES })
  category: CategoryValue;
}

export class TaskSummaryResponse {
  @ApiPropertyOptional({ type: String, nullable: true })
  assigneeName?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: 'Actor of the current assignment, including a reassignment.' })
  assignedByName?: string | null;

  @ApiPropertyOptional()
  automaticAssignment?: boolean;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ description: 'Plain text. Do not render as HTML.' })
  title: string;

  @ApiProperty({ type: TaskStatusRefResponse })
  status: TaskStatusRefResponse;

  @ApiProperty({ enum: TASK_PRIORITIES })
  priority: TaskPriorityValue;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  assigneeId: string | null;

  @ApiProperty({ format: 'uuid' })
  creatorId: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  parentId: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  startAt: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  dueAt: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String, description: 'Set while the task is in a DONE status.' })
  completedAt: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'RRULE on a series master.' })
  recurrenceRule: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'Series timezone for local wall time.' })
  recurrenceTimeZone: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'Series master for a generated occurrence.' })
  recurrenceSourceId: string | null;

  @ApiProperty({ format: 'date', nullable: true, description: 'Occurrence date in the series timezone.' })
  recurrenceDate: string | null;

  @ApiProperty({ description: 'Due in the past and not in a DONE status.' })
  overdue: boolean;

  @ApiProperty({ description: 'Send it back with the next change.' })
  version: number;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  archivedAt: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class TaskResponse extends TaskSummaryResponse {
  @ApiProperty({ nullable: true, type: String, description: 'Plain text. Never render as HTML.' })
  description: string | null;

  @ApiProperty({ description: 'Live subtasks.' })
  subtaskCount: number;

  @ApiProperty({ description: 'Live subtasks not in a DONE status.' })
  openSubtaskCount: number;

  @ApiProperty({ description: 'Whether you watch the task.' })
  watching: boolean;
}

export class TaskWarningResponse {
  @ApiProperty({ enum: ['open-subtasks'] })
  code: 'open-subtasks';

  @ApiProperty({ description: 'Subtasks still open when the parent was completed.' })
  openSubtaskCount: number;
}

export class TaskChangeResponse extends TaskResponse {
  @ApiProperty({ type: [TaskWarningResponse], description: 'The change was made; these are for the user to see.' })
  warnings: TaskWarningResponse[];
}

export class TaskPageResponse {
  @ApiProperty({ type: [TaskSummaryResponse] })
  items: TaskSummaryResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class BoardColumnResponse {
  @ApiProperty({ type: TaskStatusResponse })
  status: TaskStatusResponse;

  @ApiProperty({ type: [TaskSummaryResponse], description: 'In board order.' })
  items: TaskSummaryResponse[];

  @ApiProperty({ nullable: true, type: String, description: 'For GET /tasks/board/{statusId}.' })
  nextCursor: string | null;
}

export class BoardResponse {
  @ApiProperty({ type: [BoardColumnResponse], description: 'One per live status, in position order.' })
  columns: BoardColumnResponse[];
}

export class FieldChangeResponse {
  @ApiProperty({ example: 'statusId' })
  field: string;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'Absent for text fields and the board key, which are named only.' })
  from?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String })
  to?: string | null;
}

export class TaskActivityResponse {
  @ApiPropertyOptional({ type: String, nullable: true })
  actorName?: string | null;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ACTIVITY_TYPES })
  type: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  actorId: string | null;

  @ApiProperty({ type: [FieldChangeResponse] })
  changes: FieldChangeResponse[];

  @ApiPropertyOptional({ format: 'uuid', description: 'WATCHER_CHANGED: whose watch changed.' })
  userId?: string;

  @ApiPropertyOptional({ enum: ['added', 'removed'], description: 'WATCHER_CHANGED only.' })
  watcher?: 'added' | 'removed';

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class TaskActivityPageResponse {
  @ApiProperty({ type: [TaskActivityResponse] })
  items: TaskActivityResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class TaskWatcherResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class TaskWatcherPageResponse {
  @ApiProperty({ type: [TaskWatcherResponse] })
  items: TaskWatcherResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

// ---------------------------------------------------------------- comments and mentions (deliverable 9b)

export class CreateCommentDto {
  @ApiProperty({ format: 'uuid', description: 'The task to add the comment to.' })
  @IsUUID()
  taskId: string;

  @ApiProperty({ maxLength: DESCRIPTION_MAX_LENGTH, description: 'Plain text, 1 to 5000 characters. Never render as HTML.' })
  @IsString()
  @MaxLength(DESCRIPTION_MAX_LENGTH * 4)
  body: string;
}

export class CommentResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  taskId: string;

  @ApiProperty({ format: 'uuid', nullable: true })
  authorId: string | null;

  @ApiProperty()
  body: string;

  @ApiProperty({ type: [String], description: 'Mentioned user ids resolved from the body.' })
  mentionedUserIds: string[];

  @ApiProperty({ format: 'date-time', nullable: true })
  deletedAt: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class CommentListQueryDto extends PageQueryDto {}

export class CommentListResponse {
  @ApiProperty({ type: [CommentResponse] })
  items: CommentResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

// ---------------------------------------------------------------- attachments (deliverable 9b)

export class CreateAttachmentDto {
  @ApiProperty({ maxLength: 500, description: 'Original file name for display.' })
  @IsString()
  @MaxLength(500)
  fileName: string;

  @ApiProperty({ maxLength: 200, description: 'MIME type, for example image/jpeg.' })
  @IsString()
  @MaxLength(200)
  contentType: string;

  @ApiProperty({ description: 'File size in bytes. Max 25 MB.' })
  @IsInt()
  @Min(1)
  @Max(25 * 1024 * 1024)
  sizeBytes: number;
}

export class AttachmentResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  taskId: string;

  @ApiProperty()
  fileName: string;

  @ApiProperty()
  contentType: string;

  @ApiProperty()
  sizeBytes: number;

  @ApiProperty({ format: 'uuid' })
  uploadedById: string;

  @ApiProperty({ format: 'date-time', nullable: true })
  deletedAt: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;

  @ApiProperty({ description: 'A presigned PUT URL to upload the file. Valid for 5 minutes; null on list responses.', nullable: true })
  uploadUrl: string | null;
}
