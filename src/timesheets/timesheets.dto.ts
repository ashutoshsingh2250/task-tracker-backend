import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { IsCalendarDate } from '../attendance/attendance.dto.js';

export const ENTRY_STATUSES = ['DRAFT', 'SUBMITTED', 'APPROVED', 'REJECTED'] as const;
export type TimeEntryStatusValue = (typeof ENTRY_STATUSES)[number];

const nullable = ValidateIf((_object: unknown, value: unknown) => value !== null && value !== undefined);

export class CreateTimeEntryDto {
  @ApiProperty({ format: 'date', description: 'The day, YYYY-MM-DD. Today or earlier.' })
  @IsCalendarDate()
  workDate: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'The task the time is logged against. Omit for time not tied to a task.' })
  @IsOptional()
  @IsUUID()
  taskId?: string;

  @ApiProperty({ minimum: 1, maximum: 1440, description: 'Whole minutes, 1 to 1440 (a full day).' })
  @IsInt()
  @Min(1)
  @Max(1440)
  minutes: number;

  @ApiPropertyOptional({ maxLength: 500, description: 'At most 500 characters. Not stored in audit logs.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class UpdateTimeEntryDto {
  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'The task, or null to unassign.' })
  @IsOptional()
  @nullable
  @IsUUID()
  taskId?: string | null;

  @ApiPropertyOptional({ minimum: 1, maximum: 1440 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  minutes?: number;

  @ApiPropertyOptional({ maxLength: 500, nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class WeekQueryDto {
  @ApiPropertyOptional({ format: 'date', description: 'The week, named by its Monday, YYYY-MM-DD. Default: the current week.' })
  @IsOptional()
  @IsCalendarDate()
  week?: string;
}

export class UtilizationQueryDto {
  @ApiPropertyOptional({ format: 'date', description: 'The window start, YYYY-MM-DD. Default: the start of the current month.' })
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @ApiPropertyOptional({ format: 'date', description: 'The window end, YYYY-MM-DD. Default: today.' })
  @IsOptional()
  @IsCalendarDate()
  to?: string;
}

// ------------------------------------------------------------------ responses

export interface TimeEntryView {
  id: string;
  workDate: string;
  taskId: string | null;
  task: { id: string; title: string } | null;
  minutes: number;
  note: string | null;
  status: TimeEntryStatusValue;
  submittedAt: string | null;
  approvedById: string | null;
  approvedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WeekDayView {
  date: string;
  loggedMinutes: number;
  workedMinutes: number;
  toleranceMinutes: number;
  /** True when the day's logged time exceeds the worked time by more than the tolerance. */
  exceeds: boolean;
}

export interface WeekView {
  /** The week, named by its Monday, YYYY-MM-DD. */
  week: string;
  entries: TimeEntryView[];
  /** One row per day of the week that has a logged entry or a worked time, with the overrun flag. */
  days: WeekDayView[];
  totalMinutes: number;
  /** The days of the week whose logged time exceeds the worked time by more than the tolerance. */
  overruns: string[];
}

export interface PendingEntryItem {
  entry: TimeEntryView;
  requester: { id: string; name: string; employeeCode: string | null; managerId: string | null };
}

export interface PendingPage {
  items: PendingEntryItem[];
  nextCursor: string | null;
}

export interface WeekDecisionResult {
  week: string;
  status: 'APPROVED' | 'REJECTED';
  entryCount: number;
  minutesTotal: number;
}

export interface UtilizationTaskRow {
  taskId: string | null;
  task: { id: string; title: string } | null;
  minutes: number;
}

export interface UtilizationUserRow {
  userId: string;
  name: string;
  totalMinutes: number;
  byTask: UtilizationTaskRow[];
}

export interface UtilizationView {
  from: string;
  to: string;
  users: UtilizationUserRow[];
}

export class WeekDecisionDto {
  @ApiPropertyOptional({ format: 'date', description: 'The week, named by its Monday, YYYY-MM-DD. Default: the current week.' })
  @IsOptional()
  @IsCalendarDate()
  week?: string;
}

export class UpdateTimesheetSettingsDto {
  @ApiPropertyOptional({ minimum: 0, maximum: 480, description: 'Whole minutes, 0 to 480: how far logged time may exceed worked time before the week view warns.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(480)
  workLogToleranceMinutes?: number;
}

export class TimesheetSettingsResponse {
  @ApiProperty({ minimum: 0, maximum: 480, description: 'How far logged time may exceed worked time before the week view warns.' })
  workLogToleranceMinutes: number;
}

export class WeekSubmitQueryDto {
  @ApiPropertyOptional({ format: 'date', description: 'The week, named by its Monday, YYYY-MM-DD. Default: the current week.' })
  @IsOptional()
  @IsCalendarDate()
  week?: string;
}

// ------------------------------------------------------------------ swagger responses

export class TimeEntryTaskResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;
}

export class TimeEntryResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ format: 'uuid', nullable: true, description: 'The task the time is logged against, or null.' })
  taskId: string | null;

  @ApiProperty({ type: TimeEntryTaskResponse, nullable: true })
  task: { id: string; title: string } | null;

  @ApiProperty({ example: 480 })
  minutes: number;

  @ApiProperty({ nullable: true, type: String, description: 'Plain text. Shown to the owner and approvers; never stored in the audit log.' })
  note: string | null;

  @ApiProperty({ enum: ENTRY_STATUSES })
  status: TimeEntryStatusValue;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  submittedAt: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The approver, when APPROVED.' })
  approvedById: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  approvedAt: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class WeekDayResponse {
  @ApiProperty({ format: 'date' })
  date: string;

  @ApiProperty({ example: 480 })
  loggedMinutes: number;

  @ApiProperty({ example: 450 })
  workedMinutes: number;

  @ApiProperty({ example: 30 })
  toleranceMinutes: number;

  @ApiProperty({ example: false, description: "True when the day's logged time exceeds the worked time by more than the tolerance." })
  exceeds: boolean;
}

export class WeekResponse {
  @ApiProperty({ format: 'date', description: 'The week, named by its Monday.' })
  week: string;

  @ApiProperty({ type: [TimeEntryResponse] })
  entries: TimeEntryResponse[];

  @ApiProperty({ type: [WeekDayResponse], description: 'One row per day of the week that has a logged entry or a worked time, with the overrun flag.' })
  days: WeekDayResponse[];

  @ApiProperty({ example: 2400 })
  totalMinutes: number;

  @ApiProperty({ type: [String], description: 'The days of the week whose logged time exceeds the worked time by more than the tolerance.' })
  overruns: string[];
}

export class WeekSubmitResponse {
  @ApiProperty({ format: 'date' })
  week: string;

  @ApiProperty({ enum: ['SUBMITTED'] })
  status: 'SUBMITTED';

  @ApiProperty({ example: 4 })
  entryCount: number;

  @ApiProperty({ example: 2100 })
  minutesTotal: number;
}

export class WeekDecisionResponse {
  @ApiProperty({ format: 'date' })
  week: string;

  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] })
  status: 'APPROVED' | 'REJECTED';

  @ApiProperty({ example: 4 })
  entryCount: number;

  @ApiProperty({ example: 2100 })
  minutesTotal: number;
}

export class PendingEntryRequesterResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  employeeCode: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  managerId: string | null;
}

export class PendingEntryResponse {
  @ApiProperty({ type: TimeEntryResponse })
  entry: TimeEntryResponse;

  @ApiProperty({ type: PendingEntryRequesterResponse })
  requester: PendingEntryRequesterResponse;
}

export class PendingPageResponse {
  @ApiProperty({ type: [PendingEntryResponse] })
  items: PendingEntryResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class UtilizationTaskRowResponse {
  @ApiProperty({ format: 'uuid', nullable: true, description: 'The task, or null for time not tied to a task.' })
  taskId: string | null;

  @ApiProperty({ type: TimeEntryTaskResponse, nullable: true })
  task: { id: string; title: string } | null;

  @ApiProperty({ example: 960 })
  minutes: number;
}

export class UtilizationUserRowResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ example: 1920 })
  totalMinutes: number;

  @ApiProperty({ type: [UtilizationTaskRowResponse] })
  byTask: UtilizationTaskRowResponse[];
}

export class UtilizationResponse {
  @ApiProperty({ format: 'date' })
  from: string;

  @ApiProperty({ format: 'date' })
  to: string;

  @ApiProperty({ type: [UtilizationUserRowResponse], description: 'The approved minutes per user and task, for the people timesheets:read reaches, largest first.' })
  users: UtilizationUserRowResponse[];
}