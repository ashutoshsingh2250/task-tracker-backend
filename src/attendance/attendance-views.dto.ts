import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { GeoPointResponse } from '../users/users.dto.js';
import { IsCalendarDate } from './attendance.dto.js';
import { DAY_STATUSES, MinTrimmedLength, RequesterResponse, StoredDayResponse } from './regularization.dto.js';

export const MAX_REGISTER_DAYS = 62;
export const REVIEW_COMMENT_MIN_LENGTH = 3;
export const REVIEW_COMMENT_MAX_LENGTH = 500;
export const REVIEW_DECISIONS = ['ACKNOWLEDGED', 'REJECTED'] as const;
export type ReviewDecisionValue = (typeof REVIEW_DECISIONS)[number];
type DayStatusValue = (typeof DAY_STATUSES)[number];

const NEXT_CURSOR = { nullable: true, type: String, description: 'Pass as cursor for the next page; null on the last page.' };

export class PlacementQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  siteId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: "People in this team (their current placement)." })
  @IsOptional()
  @IsUUID()
  teamId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'People in this department (their current placement; sub-departments not included).' })
  @IsOptional()
  @IsUUID()
  departmentId?: string;
}

export class RegisterQueryDto extends PlacementQueryDto {
  @ApiProperty({ format: 'date', description: 'First work date, inclusive.' })
  @IsCalendarDate()
  from: string;

  @ApiProperty({ format: 'date', description: `Last work date, inclusive; at most ${MAX_REGISTER_DAYS} days from the first.` })
  @IsCalendarDate()
  to: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'One person. 403 out-of-scope if attendance:read does not cover them.' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ enum: DAY_STATUSES })
  @IsOptional()
  @IsIn(DAY_STATUSES)
  status?: DayStatusValue;
}

export class DayMapQueryDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  userId: string;

  @ApiProperty({ format: 'date' })
  @IsCalendarDate()
  workDate: string;
}

export class ReviewPunchDto {
  @ApiProperty({ enum: REVIEW_DECISIONS, description: 'REJECTED takes the punch out of attendance; the day is recomputed.' })
  @IsIn(REVIEW_DECISIONS)
  decision: ReviewDecisionValue;

  @ApiProperty({ minLength: REVIEW_COMMENT_MIN_LENGTH, maxLength: REVIEW_COMMENT_MAX_LENGTH, description: 'Plain text, stored as given. Do not render as HTML.' })
  @IsString()
  @MinTrimmedLength(REVIEW_COMMENT_MIN_LENGTH)
  @MaxLength(REVIEW_COMMENT_MAX_LENGTH)
  comment: string;
}

export class LiveBoardEntryResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  employeeCode: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'Where the person checked in.' })
  siteId: string | null;

  @ApiProperty({ nullable: true, type: String })
  siteName: string | null;

  @ApiProperty({ format: 'date-time', description: 'The check-in.' })
  lastPunchAt: string;

  @ApiProperty({ description: 'Whether the check-in was flagged.' })
  flagged: boolean;
}

export class LiveBoardPage {
  @ApiProperty({ type: [LiveBoardEntryResponse], description: 'By site name, then name.' })
  items: LiveBoardEntryResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;

  @ApiProperty({ format: 'date-time', description: 'The server time the board was read at.' })
  asOf: string;
}

export class RegularizationSummaryResponse {
  @ApiProperty({ description: 'An approved correction is in force: the day is computed from its punches.' })
  applied: boolean;

  @ApiProperty({ description: 'Approved corrections of the date that a later one superseded.' })
  supersededCount: number;
}

export class RegisterEntryResponse extends StoredDayResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: RequesterResponse })
  user: RequesterResponse;

  @ApiProperty({ type: RegularizationSummaryResponse })
  regularization: RegularizationSummaryResponse;
}

export class RegisterPage {
  @ApiProperty({ type: [RegisterEntryResponse], description: 'By work date, then name.' })
  items: RegisterEntryResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class MyScheduleShiftResponse {
  @ApiProperty({ type: Number, nullable: true })
  flexWindowMinutes: number | null;

  @ApiProperty()
  halfDayPercent: number;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ example: '09:00', description: 'Local time at the employee\'s site.' })
  startTime: string;

  @ApiProperty({ example: '18:00', description: 'Local time at the employee\'s site; earlier than startTime means next day.' })
  endTime: string;

  @ApiProperty()
  breakMinutes: number;

  @ApiProperty()
  graceMinutes: number;

  @ApiProperty({ type: [String], enum: ['MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT', 'SUN'] })
  workingDays: Array<'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN'>;
}

export class MyScheduleDayResponse {
  @ApiProperty()
  status: string;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  firstIn: string | null;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  lastOut: string | null;

  @ApiProperty()
  workedMinutes: number;
}

export class MySchedulePunchResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['IN', 'OUT'] })
  type: 'IN' | 'OUT';

  @ApiProperty({ format: 'date-time' })
  occurredAt: string;

  @ApiProperty({ enum: ['ACCEPTED', 'FLAGGED', 'REJECTED'] })
  status: string;

  @ApiProperty({ type: [String] })
  flags: string[];
}

/** The authenticated user's assigned shift for their current site-local work date. */
export class FlexibleProgressResponse {
  @ApiProperty() requiredMinutes: number;
  @ApiProperty() workedMinutes: number;
  @ApiProperty() remainingMinutes: number;
  @ApiProperty({ type: String, nullable: true }) expectedOut: string | null;
}

export class MyScheduleResponse {
  @ApiPropertyOptional({ type: FlexibleProgressResponse })
  flexible?: FlexibleProgressResponse;

  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ description: 'IANA timezone used for workDate and shift times.' })
  timezone: string;

  @ApiProperty({ type: MyScheduleShiftResponse, nullable: true, description: 'Null when no shift assignment covers this work date.' })
  shift: MyScheduleShiftResponse | null;

  @ApiProperty({ type: MyScheduleDayResponse, nullable: true, description: 'The signed-in user\'s stored attendance summary for this work date.' })
  day: MyScheduleDayResponse | null;

  @ApiProperty({ type: [MySchedulePunchResponse], description: 'The signed-in user\'s punches for this work date, without location or device data.' })
  punches: MySchedulePunchResponse[];
}

export class SiteRefResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;
}

export class FlaggedPunchResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ type: RequesterResponse })
  user: RequesterResponse;

  @ApiProperty({ enum: ['IN', 'OUT'] })
  type: 'IN' | 'OUT';

  @ApiProperty({ format: 'date-time' })
  serverTime: string;

  @ApiProperty({ format: 'date', nullable: true, type: String })
  workDate: string | null;

  @ApiProperty({ type: [String] })
  flags: string[];

  @ApiProperty({ nullable: true, type: Number, description: 'Reported accuracy, in metres.' })
  accuracyM: number | null;

  @ApiProperty({ nullable: true, type: Number, description: 'Distance to the nearest active geofence of the site, in metres.' })
  distanceM: number | null;

  @ApiProperty({ nullable: true, type: Boolean })
  withinGeofence: boolean | null;

  @ApiProperty()
  hasSelfie: boolean;

  @ApiProperty({ type: SiteRefResponse, nullable: true })
  site: SiteRefResponse | null;
}

export class FlaggedPunchPage {
  @ApiProperty({ type: [FlaggedPunchResponse], description: 'Oldest first. No position, device, or selfie key.' })
  items: FlaggedPunchResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class PunchReviewResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  punchId: string;

  @ApiProperty({ format: 'uuid', description: "The punch's owner." })
  userId: string;

  @ApiProperty({ format: 'uuid' })
  reviewerId: string;

  @ApiProperty({ enum: REVIEW_DECISIONS })
  decision: ReviewDecisionValue;

  @ApiProperty({ description: 'Plain text. Do not render as HTML.' })
  comment: string;

  @ApiProperty({ format: 'date-time' })
  createdAt: string;
}

export class PunchReviewResultResponse {
  @ApiProperty({ type: PunchReviewResponse })
  review: PunchReviewResponse;

  @ApiProperty({ type: StoredDayResponse, nullable: true, description: 'The stored day; after a rejection, as recomputed in the same transaction.' })
  day: StoredDayResponse | null;
}

export class SelfieViewResponse {
  @ApiProperty({ description: 'A presigned GET URL. Do not store or share it.' })
  url: string;

  @ApiProperty({ format: 'date-time', description: 'When the URL stops working: 60 seconds after it was issued.' })
  expiresAt: string;
}

export class MapReviewResponse {
  @ApiProperty({ enum: REVIEW_DECISIONS })
  decision: ReviewDecisionValue;

  @ApiProperty({ format: 'uuid' })
  reviewerId: string;

  @ApiProperty({ format: 'date-time' })
  reviewedAt: string;
}

export class MapPunchResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['IN', 'OUT'] })
  type: 'IN' | 'OUT';

  @ApiProperty({ format: 'date-time' })
  occurredAt: string;

  @ApiProperty({ format: 'date-time' })
  serverTime: string;

  @ApiProperty({ enum: ['ACCEPTED', 'FLAGGED', 'REJECTED'] })
  status: string;

  @ApiProperty({ type: [String] })
  flags: string[];

  @ApiProperty({ nullable: true, type: String })
  rejectionReason: string | null;

  @ApiProperty({ enum: ['WEB', 'IOS', 'ANDROID', 'API', 'REGULARIZATION'] })
  source: string;

  @ApiProperty({ type: GeoPointResponse, nullable: true, description: 'null for a regularization punch.' })
  position: GeoPointResponse | null;

  @ApiProperty({ nullable: true, type: Number })
  accuracyM: number | null;

  @ApiProperty({ nullable: true, type: Number })
  distanceM: number | null;

  @ApiProperty({ nullable: true, type: Boolean })
  withinGeofence: boolean | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The geofence the punch was inside, if any.' })
  geofenceId: string | null;

  @ApiProperty()
  hasSelfie: boolean;

  @ApiProperty({ type: MapReviewResponse, nullable: true })
  review: MapReviewResponse | null;
}

export class MapGeofenceResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: GeoPointResponse })
  center: GeoPointResponse;

  @ApiProperty()
  radiusM: number;

  @ApiProperty()
  active: boolean;
}

export class DayMapResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: "The day's site." })
  siteId: string | null;

  @ApiProperty()
  timezone: string;

  @ApiProperty({ type: [MapPunchResponse], description: 'Every punch toward the date, any status or source, in the order they happened.' })
  punches: MapPunchResponse[];

  @ApiProperty({ type: [MapGeofenceResponse], description: "The site's active geofences, and any geofence a punch was inside." })
  geofences: MapGeofenceResponse[];
}
