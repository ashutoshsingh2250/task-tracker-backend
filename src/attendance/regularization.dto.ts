import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsOptional, IsString, Matches, MaxLength, ValidateBy } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { IsCalendarDate } from './attendance.dto.js';
import { COMMENT_MAX_LENGTH, CORRECTION_TYPES, type CorrectionTypeValue, REASON_MAX_LENGTH, REASON_MIN_LENGTH, REJECT_COMMENT_MIN_LENGTH } from './regularization-rules.js';

const STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'] as const;
export const DAY_STATUSES = ['PRESENT', 'ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKOFF', 'INCOMPLETE', 'HALF_DAY', 'REGULARIZATION_PENDING'] as const;
type StatusValue = (typeof STATUSES)[number];
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
const OFFSET_MESSAGE = 'Include the offset, for example +05:30 or Z.';

/** At least `min` characters besides leading and trailing whitespace. */
export function MinTrimmedLength(min: number): PropertyDecorator {
  return ValidateBy({
    name: 'minTrimmedLength',
    validator: {
      validate: (value: unknown) => typeof value === 'string' && value.trim().length >= min,
      defaultMessage: () => `Write at least ${min} characters.`,
    },
  });
}

/** No user identifier: a request is always the signed-in user's own. */
export class CreateRegularizationDto {
  @ApiProperty({ format: 'date', example: '2026-12-04', description: 'The work date to correct, in the site timezone.' })
  @IsCalendarDate()
  workDate: string;

  @ApiProperty({ enum: CORRECTION_TYPES })
  @IsIn(CORRECTION_TYPES)
  correctionType: CorrectionTypeValue;

  @ApiProperty({ example: '2026-12-04T09:00:00+05:30', description: 'The check-in time to record, ISO 8601 with an offset.' })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(OFFSET, { message: OFFSET_MESSAGE })
  proposedIn: string;

  @ApiProperty({ example: '2026-12-04T18:00:00+05:30', description: 'The check-out time to record, after proposedIn and less than 24 hours later.' })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(OFFSET, { message: OFFSET_MESSAGE })
  proposedOut: string;

  @ApiProperty({ minLength: REASON_MIN_LENGTH, maxLength: REASON_MAX_LENGTH, description: 'Plain text, stored as given. Clients must not render it as HTML.' })
  @IsString()
  @MinTrimmedLength(REASON_MIN_LENGTH)
  @MaxLength(REASON_MAX_LENGTH)
  reason: string;
}

export class MyRegularizationsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: STATUSES })
  @IsOptional()
  @IsIn(STATUSES)
  status?: StatusValue;
}

export class ApproveRegularizationDto {
  @ApiPropertyOptional({ maxLength: COMMENT_MAX_LENGTH, description: 'Plain text, shown to the requester.' })
  @IsOptional()
  @IsString()
  @MaxLength(COMMENT_MAX_LENGTH)
  comment?: string;
}

export class RejectRegularizationDto {
  @ApiProperty({ minLength: REJECT_COMMENT_MIN_LENGTH, maxLength: COMMENT_MAX_LENGTH, description: 'Why the request was rejected. Plain text, shown to the requester.' })
  @IsString()
  @MinTrimmedLength(REJECT_COMMENT_MIN_LENGTH)
  @MaxLength(COMMENT_MAX_LENGTH)
  comment: string;
}

export class RegularizationResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid', description: 'The requester.' })
  userId: string;

  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ enum: CORRECTION_TYPES })
  correctionType: CorrectionTypeValue;

  @ApiProperty({ format: 'date-time' })
  proposedIn: string;

  @ApiProperty({ format: 'date-time' })
  proposedOut: string;

  @ApiProperty({ description: 'Plain text. Do not render as HTML.' })
  reason: string;

  @ApiProperty({ enum: STATUSES })
  status: StatusValue;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'Who approved or rejected it.' })
  reviewerId: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  reviewedAt: string | null;

  @ApiProperty({ nullable: true, type: String, description: 'The decision comment. Plain text.' })
  reviewComment: string | null;

  @ApiProperty({
    format: 'uuid',
    nullable: true,
    type: String,
    description: 'Set on an approved request once a later approved request for the same date replaced it; its punches no longer count.',
  })
  supersededByRequestId: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;

  @ApiProperty({ format: 'date-time' })
  updatedAt: string;
}

export class StoredDayResponse {
  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ enum: DAY_STATUSES })
  status: string;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  firstIn: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  lastOut: string | null;

  @ApiProperty()
  workedMinutes: number;

  @ApiProperty()
  lateMinutes: number;

  @ApiProperty()
  earlyOutMinutes: number;

  @ApiProperty()
  overtimeMinutes: number;

  @ApiProperty()
  breakMinutes: number;

  @ApiProperty({ type: [String], description: 'WORKED_ON_LEAVE, WORKED_ON_HOLIDAY, WORKED_ON_WEEKOFF, PUNCH_REJECTED_ON_REVIEW.' })
  reviewFlags: string[];

  @ApiProperty({ format: 'date-time', nullable: true, type: String, description: 'Set once the day is final.' })
  finalizedAt: string | null;
}

export class ReviewPunchResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['IN', 'OUT'] })
  type: 'IN' | 'OUT';

  @ApiProperty({ format: 'date-time', description: 'When the person checked in or out (the approved time for a regularization).' })
  occurredAt: string;

  @ApiProperty({ format: 'date-time', description: 'When the server recorded it.' })
  serverTime: string;

  @ApiProperty({ enum: ['ACCEPTED', 'FLAGGED', 'REJECTED'] })
  status: string;

  @ApiProperty({ type: [String] })
  flags: string[];

  @ApiProperty({ nullable: true, type: String })
  rejectionReason: string | null;

  @ApiProperty({ enum: ['WEB', 'IOS', 'ANDROID', 'API', 'REGULARIZATION'] })
  source: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  regularizationRequestId: string | null;
}

export class RequesterResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  employeeCode: string | null;
}

export class PendingRegularizationResponse extends RegularizationResponse {
  @ApiProperty({ type: RequesterResponse })
  requester: RequesterResponse;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The approved request for the date that approving this one would replace, or null.' })
  supersedesRequestId: string | null;

  @ApiProperty({ type: [ReviewPunchResponse], description: "The date's punches, any status or source. No position, device, or selfie." })
  punches: ReviewPunchResponse[];

  @ApiProperty({ type: StoredDayResponse, nullable: true, description: 'The stored day, or null if none is stored yet.' })
  day: StoredDayResponse | null;
}

export class RegularizationDecisionResponse {
  @ApiProperty({ type: RegularizationResponse })
  request: RegularizationResponse;

  @ApiProperty({
    type: StoredDayResponse,
    nullable: true,
    description: 'The stored day. After approval it is recomputed (and finalized again if it was final); after rejection the worker recomputes it shortly.',
  })
  day: StoredDayResponse | null;
}

const NEXT_CURSOR = { nullable: true, type: String, description: 'Pass as cursor for the next page; null on the last page.' };

export class RegularizationPage {
  @ApiProperty({ type: [RegularizationResponse] })
  items: RegularizationResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class PendingRegularizationPage {
  @ApiProperty({ type: [PendingRegularizationResponse] })
  items: PendingRegularizationResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}
