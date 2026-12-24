import { PageQueryDto } from '../common/pagination.js';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsCalendarDate } from '../attendance/attendance.dto.js';
import { IsIn, IsInt, IsOptional, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { REPORT_TYPES } from './reports.catalog.js';

export const EXPORT_FORMATS = ['CSV', 'XLSX', 'PDF'] as const;

/** The window, person, site, and year params a report may carry (ids, dates, and enums only). */
export class ReportQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'date', description: 'The window start, YYYY-MM-DD.' })
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @ApiPropertyOptional({ format: 'date', description: 'The window end, YYYY-MM-DD.' })
  @IsOptional()
  @IsCalendarDate()
  to?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'A person, for the attendance register.' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'A site, for the attendance register.' })
  @IsOptional()
  @IsUUID()
  siteId?: string;

  @ApiPropertyOptional({ description: 'The year, for leave balances, 2000 to 2100.' })
  @IsOptional()
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}

/** A scheduled report: generate and email on an interval (basic, Section 8.8). */
export class CreateScheduleDto {
  @ApiProperty({ description: 'The report type, one of the catalog keys.' })
  @IsIn([...REPORT_TYPES])
  type: string;

  @ApiProperty({ enum: EXPORT_FORMATS, description: 'The file format: CSV, XLSX, or PDF.' })
  @IsIn([...EXPORT_FORMATS])
  @MaxLength(4)
  format: string;

  @ApiPropertyOptional({ description: 'The report params, ids, dates, and enums only.' })
  @IsOptional()
  params?: Record<string, unknown>;

  @ApiProperty({ minimum: 1, maximum: 366, description: 'The interval in days: 1 is daily, up to yearly.' })
  @IsInt()
  @Min(1)
  @Max(366)
  intervalDays: number;
}

// ------------------------------------------------------------------ response types

/** One standard report: its title, context, headers, and rows, for inline reads. */
export class ReportView {
  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;

  @ApiProperty()
  type: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ nullable: true, description: 'The window, a person, or a year, shown under the title.' })
  context: string | null;

  @ApiProperty()
  headers: string[];

  @ApiProperty()
  rows: (string | number | null)[][];

  @ApiPropertyOptional({ type: 'array', items: { type: 'string', nullable: true }, description: 'Task ID per row for task and utilization reports. Null for unlinked entries.' })
  taskIds?: (string | null)[];
}

export class ExportCreatedResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'QUEUED' })
  status: string;
}

export class ExportStatusResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['QUEUED', 'RUNNING', 'READY', 'FAILED'] })
  status: string;

  @ApiProperty({ nullable: true, description: 'A signed GET URL valid for 15 minutes, when the export is READY.' })
  url: string | null;

  @ApiProperty({ nullable: true, description: 'A safe error class when the export FAILED.' })
  error: string | null;
}

export class ExportListItem {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  reportType: string;

  @ApiProperty()
  format: string;

  @ApiProperty({ enum: ['QUEUED', 'RUNNING', 'READY', 'FAILED'] })
  status: string;

  @ApiProperty()
  createdAt: string;
}

export class ScheduleView {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  type: string;

  @ApiProperty()
  format: string;

  @ApiProperty()
  params: Record<string, unknown>;

  @ApiProperty()
  intervalDays: number;

  @ApiProperty()
  nextRunAt: string;

  @ApiProperty({ nullable: true, description: 'The local date the last run was sent for.' })
  lastRunLocalDate: string | null;
}

/** The caller's own punch state on the Today screen. */
export class TodayPunchState {
  @ApiProperty()
  status: string;

  @ApiProperty()
  workedMinutes: number;

  @ApiProperty({ nullable: true })
  firstIn: string | null;

  @ApiProperty({ nullable: true })
  lastOut: string | null;
}

/** An open, due task on the Today screen. */
export class TodayTask {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty()
  dueAt: string;

  @ApiProperty()
  priority: string;
}

export class TodayStartingTask {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty()
  startAt: string;

  @ApiProperty()
  priority: string;
}

/** A leave balance on the Today screen. */
export class TodayLeave {
  @ApiProperty()
  type: string;

  @ApiProperty()
  balance: number;

  @ApiProperty()
  used: number;

  @ApiProperty()
  remaining: number;
}

export class TodayPunchSession {
  @ApiProperty({ description: 'True while the latest counted device punch is an IN and its work date is still open.' })
  open: boolean;

  @ApiProperty({ nullable: true, type: String, format: 'date-time', description: 'The latest counted check-in when the session is open.' })
  startedAt: string | null;
}

/** The role-based Today screen (PROJECT_SPEC.md Section 8.8). */
export class TodayResponse {
  @ApiProperty()
  accuracyThresholdM: number;

  @ApiProperty()
  asOf: string;

  @ApiProperty()
  date: string;

  @ApiProperty({ nullable: true, type: TodayPunchState })
  punchState: TodayPunchState | null;

  @ApiProperty({ type: () => TodayPunchSession, description: 'The authoritative current punch session, independent of the day summary.' })
  punchSession: TodayPunchSession;

  @ApiProperty()
  flaggedCount: number;

  @ApiProperty({ type: [TodayTask] })
  dueTasks: TodayTask[];

  @ApiPropertyOptional({ type: [TodayStartingTask], description: 'Open tasks starting today without a deadline due today or earlier.' })
  startingTasks?: TodayStartingTask[];

  @ApiProperty({ type: [TodayLeave] })
  leave: TodayLeave[];
}
