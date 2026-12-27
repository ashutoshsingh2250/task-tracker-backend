import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';
import { GeoPointResponse } from '../users/users.dto.js';
import { WEEKDAYS, type WeekdayValue } from './attendance-rules.js';
import { SELFIE_CONTENT_TYPE } from './selfie-storage.js';

/** Reported accuracy above this is not a GPS fix worth recording. */
export const MAX_REPORTED_ACCURACY_M = 50_000;

const STATUSES = ['PRESENT', 'ABSENT', 'LEAVE', 'HOLIDAY', 'WEEKOFF', 'INCOMPLETE', 'HALF_DAY', 'REGULARIZATION_PENDING'] as const;
const REVIEW_FLAGS = ['WORKED_ON_LEAVE', 'WORKED_ON_HOLIDAY', 'WORKED_ON_WEEKOFF', 'PUNCH_REJECTED_ON_REVIEW'] as const;
const FLAGS = ['LOW_ACCURACY', 'OUTSIDE_GEOFENCE', 'CLOCK_SKEW', 'IMPOSSIBLE_TRAVEL', 'STATIC_LOCATION', 'MOCK_SUSPECTED', 'OFFLINE_SYNC'] as const;

/** No user identifier: the punch is always the signed-in user's own. */
export class PunchDto {
  @ApiProperty({ enum: ['IN', 'OUT'] })
  @IsIn(['IN', 'OUT'])
  type: 'IN' | 'OUT';

  @ApiProperty({ minimum: -90, maximum: 90, example: 18.5204 })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-90)
  @Max(90)
  lat: number;

  @ApiProperty({ minimum: -180, maximum: 180, example: 73.8567 })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(-180)
  @Max(180)
  lng: number;

  @ApiProperty({ minimum: 0, maximum: MAX_REPORTED_ACCURACY_M, description: 'The fix accuracy the device reported, metres.' })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_REPORTED_ACCURACY_M)
  accuracyM: number;

  @ApiProperty({ example: '2026-12-05T09:01:12+05:30', description: 'The device time, ISO 8601 with an offset. Only compared; the server time is authoritative.' })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(Z|[+-]\d{2}:\d{2})$/, { message: 'Include the offset, for example +05:30 or Z.' })
  clientTime: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Client-generated. Same as the Idempotency-Key header; send either.' })
  @IsOptional()
  @IsUUID()
  idempotencyKey?: string;

  @ApiPropertyOptional({ maxLength: 128, description: 'A stable id the client keeps for this device.' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,128}$/, { message: 'Use up to 128 letters, digits, and . _ : -' })
  deviceId?: string;

  @ApiPropertyOptional({ description: 'The key from POST /attendance/selfie-uploads, after the upload.' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9/._-]{1,200}$/, { message: 'Use the key returned for the upload.' })
  selfieKey?: string;
}

export class SelfieUploadResponse {
  @ApiProperty({ description: 'Send it as selfieKey with the punch.' })
  key: string;

  @ApiProperty({ description: 'A presigned URL. PUT the JPEG here before it expires.' })
  uploadUrl: string;

  @ApiProperty({ enum: ['PUT'] })
  method: 'PUT';

  @ApiProperty({ example: { 'Content-Type': SELFIE_CONTENT_TYPE } })
  headers: Record<string, string>;

  @ApiProperty()
  maxBytes: number;

  @ApiProperty({ format: 'date-time' })
  expiresAt: string;
}

export class PunchRecordResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ enum: ['IN', 'OUT'] })
  type: 'IN' | 'OUT';

  @ApiProperty({ format: 'date-time', description: 'Authoritative.' })
  serverTime: string;

  @ApiProperty({ format: 'date-time', nullable: true, type: String })
  clientTime: string | null;

  @ApiProperty({ type: GeoPointResponse })
  position: GeoPointResponse;

  @ApiProperty({ nullable: true, type: Number })
  accuracyM: number | null;

  @ApiProperty({ enum: ['ACCEPTED', 'FLAGGED', 'REJECTED'] })
  status: 'ACCEPTED' | 'FLAGGED' | 'REJECTED';

  @ApiProperty({ enum: FLAGS, isArray: true })
  flags: string[];

  @ApiProperty({ enum: ['OUTSIDE_GEOFENCE', 'NO_ACTIVE_GEOFENCE'], nullable: true, type: String })
  rejectionReason: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'The nearest active geofence of the site.' })
  geofenceId: string | null;

  @ApiProperty()
  withinGeofence: boolean;

  @ApiProperty({ nullable: true, type: Number, description: 'Metres to the nearest active geofence’s center.' })
  distanceM: number | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  siteId: string | null;

  @ApiProperty({ format: 'date', nullable: true, type: String, description: 'The attendance day it counts toward.' })
  workDate: string | null;

  @ApiProperty({ nullable: true, type: String })
  selfieKey: string | null;

  @ApiProperty({ enum: ['WEB', 'IOS', 'ANDROID', 'API', 'REGULARIZATION'] })
  source: string;
}

export class ShiftTimingResponse {
  @ApiProperty({ type: Number, nullable: true })
  flexWindowMinutes: number | null;

  @ApiProperty()
  halfDayPercent: number;

  @ApiProperty({ format: 'uuid' })
  shiftId: string;

  @ApiProperty({ example: '09:00' })
  startTime: string;

  @ApiProperty({ example: '18:00' })
  endTime: string;

  @ApiProperty()
  breakMinutes: number;

  @ApiProperty()
  graceMinutes: number;

  @ApiProperty()
  overtimeThresholdMinutes: number;

  @ApiProperty({ enum: WEEKDAYS, isArray: true })
  workingDays: WeekdayValue[];
}

export class AttendanceDayResponse {
  @ApiProperty({ format: 'date' })
  workDate: string;

  @ApiProperty({ enum: STATUSES })
  status: (typeof STATUSES)[number];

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

  @ApiProperty({ description: 'Time between a check-out and the next check-in.' })
  breakMinutes: number;

  @ApiProperty({
    enum: REVIEW_FLAGS,
    isArray: true,
    description: 'Set when the user punched on approved full-day leave, a holiday, or a week-off day; the punches decide the status.',
  })
  reviewFlags: (typeof REVIEW_FLAGS)[number][];

  @ApiProperty({ type: ShiftTimingResponse, nullable: true, description: 'The shift timing the day is computed with.' })
  shift: ShiftTimingResponse | null;
}

export class PunchSessionResponse {
  @ApiProperty({ description: 'True while the latest counted device punch is an IN and its work date is still open.' })
  open: boolean;

  @ApiProperty({ nullable: true, type: String, format: 'date-time', description: 'The latest counted check-in when the session is open.' })
  startedAt: string | null;
}

export class PunchResultResponse {
  @ApiProperty({ type: PunchRecordResponse })
  punch: PunchRecordResponse;

  @ApiProperty({ type: AttendanceDayResponse, description: 'The day as computed now. The worker stores it.' })
  day: AttendanceDayResponse;

  @ApiProperty({ type: () => PunchSessionResponse, description: 'The authoritative session state after this punch request.' })
  punchSession: PunchSessionResponse;

  @ApiProperty({ description: 'True when an earlier punch was returned (same idempotency key, or a repeat within the duplicate window).' })
  replayed: boolean;
}
