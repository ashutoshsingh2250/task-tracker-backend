import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import { IsCalendarDate } from '../attendance/attendance.dto.js';
import { PageQueryDto } from '../common/pagination.js';

export const DAY_PARTS = ['FULL', 'FIRST_HALF', 'SECOND_HALF'] as const;
export const ACCRUALS = ['MONTHLY', 'YEARLY', 'ON_JOIN'] as const;

export class CreateLeaveTypeDto {
  @ApiProperty({ example: 'Sick leave' })
  @IsString()
  @Length(1, 100)
  name: string;

  @ApiProperty({ example: 'SICK', description: 'A short, stable code used in reports.' })
  @IsString()
  @Length(1, 20)
  code: string;

  @ApiProperty({ enum: ACCRUALS, description: 'How days accrue.' })
  @IsIn(ACCRUALS)
  accrual: (typeof ACCRUALS)[number];

  @ApiProperty({ minimum: 0, maximum: 100, description: 'Days credited per accrual period.' })
  @IsInt()
  @Min(0)
  @Max(100)
  accrualDays: number;

  @ApiPropertyOptional({ default: true, description: 'Half days are allowed for this type.' })
  @IsBoolean()
  @IsOptional()
  allowHalfDay?: boolean;

  @ApiPropertyOptional({ default: false, description: 'The manager approves first, then HR.' })
  @IsBoolean()
  @IsOptional()
  requiresHrApproval?: boolean;
}

export class UpdateLeaveTypeDto {
  @ApiPropertyOptional()
  @IsString()
  @Length(1, 100)
  @IsOptional()
  name?: string;

  @ApiPropertyOptional()
  @IsString()
  @Length(1, 20)
  @IsOptional()
  code?: string;

  @ApiPropertyOptional({ enum: ACCRUALS })
  @IsIn(ACCRUALS)
  @IsOptional()
  accrual?: (typeof ACCRUALS)[number];

  @ApiPropertyOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  @IsOptional()
  accrualDays?: number;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  allowHalfDay?: boolean;

  @ApiPropertyOptional()
  @IsBoolean()
  @IsOptional()
  requiresHrApproval?: boolean;
}

export class CreateLeaveRequestDto {
  @ApiProperty({ format: 'uuid', description: 'The leave type to request.' })
  @IsUUID()
  leaveTypeId: string;

  @ApiProperty({ format: 'date', description: 'The first day, YYYY-MM-DD.' })
  @IsCalendarDate()
  startDate: string;

  @ApiPropertyOptional({ format: 'date', description: 'The last day, inclusive. Defaults to startDate.' })
  @IsOptional()
  @IsCalendarDate()
  endDate?: string;

  @ApiPropertyOptional({ enum: DAY_PARTS, default: 'FULL', description: 'The day part on the first day.' })
  @IsIn(DAY_PARTS)
  @IsOptional()
  startDayPart?: (typeof DAY_PARTS)[number];

  @ApiPropertyOptional({ enum: DAY_PARTS, default: 'FULL', description: 'The day part on the last day.' })
  @IsIn(DAY_PARTS)
  @IsOptional()
  endDayPart?: (typeof DAY_PARTS)[number];

  @ApiPropertyOptional({ description: 'At most 500 characters. Not stored in audit logs.' })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  reason?: string;
}

export class LeaveDecisionDto {
  @ApiPropertyOptional({ description: 'At most 500 characters. Not stored in audit logs.' })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  note?: string;
}


export class LeaveCalendarQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: 'The window start, YYYY-MM-DD. Default: 31 days ago.' })
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @ApiPropertyOptional({ description: 'The window end, YYYY-MM-DD. Default: 31 days ahead.' })
  @IsOptional()
  @IsCalendarDate()
  to?: string;
}


// ------------------------------------------------------------------ responses

export const REQUEST_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export type LeaveRequestStatus = (typeof REQUEST_STATUSES)[number];
const REQUEST_STAGES = ['MANAGER', 'HR'] as const;

export class LeaveTypeResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ example: 'Sick leave' })
  name: string;

  @ApiProperty({ example: 'SICK' })
  code: string;

  @ApiProperty({ enum: ACCRUALS })
  accrual: string;

  @ApiProperty({ example: 10 })
  accrualDays: number;

  @ApiProperty({ example: true })
  allowHalfDay: boolean;

  @ApiProperty({ example: false })
  requiresHrApproval: boolean;

  @ApiProperty({ example: true })
  active: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class LeaveTypeListQueryDto {
  @ApiPropertyOptional({ default: 'false', description: 'Also include deactivated types.' })
  @IsOptional()
  includeInactive?: string;
}

export class LeaveRequestResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid', description: 'The requester.' })
  userId: string;

  @ApiProperty({ type: Object, nullable: true, description: 'The leave type, or null if it was removed.' })
  leaveType: { code: string; name: string; active: boolean } | null;

  @ApiProperty({ format: 'date' })
  startDate: string;

  @ApiProperty({ format: 'date' })
  endDate: string;

  @ApiProperty({ enum: DAY_PARTS })
  startDayPart: string;

  @ApiProperty({ enum: DAY_PARTS })
  endDayPart: string;

  @ApiProperty({ example: 3 })
  days: number;

  @ApiProperty({ nullable: true, type: String, description: 'Plain text. Shown to the owner and to the deciders; never stored in the audit log.' })
  reason: string | null;

  @ApiProperty({ enum: REQUEST_STATUSES })
  status: string;

  @ApiProperty({ enum: REQUEST_STAGES, description: 'The stage of the approval chain the request is at.' })
  stage: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The decider: an approver, or the requester on a cancel.' })
  decidedById: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  decidedAt: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'The decision note. Plain text.' })
  decisionNote: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class MyLeaveRequestsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: REQUEST_STATUSES })
  @IsOptional()
  status?: (typeof REQUEST_STATUSES)[number];
}

export class LeaveRequestPage {
  @ApiProperty({ type: [LeaveRequestResponse] })
  items: LeaveRequestResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class LeaveRequesterResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  employeeCode: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The requesters manager, when one is set.' })
  managerId: string | null;
}

export class PendingLeaveRequestResponse {
  @ApiProperty({ type: LeaveRequestResponse })
  request: LeaveRequestResponse;

  @ApiProperty({ type: LeaveRequesterResponse })
  requester: LeaveRequesterResponse;
}

export class PendingLeaveRequestPage {
  @ApiProperty({ type: [PendingLeaveRequestResponse] })
  items: PendingLeaveRequestResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class LeaveDecisionResponse {
  @ApiProperty({ type: LeaveRequestResponse })
  request: LeaveRequestResponse;
}

export class BalanceResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ format: 'uuid' })
  leaveTypeId: string;

  @ApiProperty({ example: 2026 })
  year: number;

  @ApiProperty({ example: 10 })
  balanceDays: number;

  @ApiProperty({ example: 4 })
  usedDays: number;

  @ApiProperty({ example: 6, description: 'balanceDays minus usedDays.' })
  availableDays: number;

  @ApiProperty({ example: 8, description: 'Days credited by accrual.' })
  creditedDays: number;

  @ApiProperty({ example: 2, description: 'Net of manual adjustments.' })
  manualDays: number;

  @ApiProperty({ type: Object, nullable: true, description: 'The leave type, or null if it was removed.' })
  leaveType: { code: string; name: string; active: boolean } | null;
}

export class BalancePage {
  @ApiProperty({ type: [BalanceResponse] })
  items: BalanceResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class TeamCalendarUserLeaves {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ type: [Object], description: 'Approved leave periods in the window: dates and half-day parts only, never the type or the reason.' })
  leaves: { id: string; startDate: string; endDate: string; startDayPart: string; endDayPart: string }[];
}

export class TeamCalendarResponse {
  @ApiProperty({ type: String, nullable: true })
  nextCursor: string | null;

  @ApiProperty({ format: 'date' })
  from: string;

  @ApiProperty({ format: 'date' })
  to: string;

  @ApiProperty({ type: [TeamCalendarUserLeaves] })
  users: TeamCalendarUserLeaves[];
}

export class AdjustBalanceDto {
  @ApiProperty({ format: 'uuid', description: 'The leave type to adjust.' })
  @IsUUID()
  leaveTypeId: string;

  @ApiProperty({ example: 2026, description: 'The balance year to adjust.' })
  @IsInt()
  year: number;

  @ApiProperty({ example: 2, description: 'Days added (positive) or removed (negative) from the credit.' })
  @IsInt()
  days: number;

  @ApiPropertyOptional({ maxLength: 500, description: 'Why the balance was adjusted. Not stored in the audit log.' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}
