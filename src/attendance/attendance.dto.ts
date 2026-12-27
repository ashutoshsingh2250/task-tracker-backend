import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmptyObject,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  Min,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { GeoPointResponse } from '../users/users.dto.js';
import { OUTSIDE_FENCE_POLICIES, type OutsideFencePolicyValue, POLICY_LIMITS } from './attendance-policy.js';
import {
  DATE_RANGE,
  isCalendarDate,
  MAX_GRACE_MINUTES,
  MAX_OVERTIME_THRESHOLD_MINUTES,
  MAX_SHIFT_MINUTES,
  WEEKDAYS,
  type WeekdayValue,
} from './attendance-rules.js';

export const MAX_ACTIVE_GEOFENCES_PER_SITE = 20;
export const GEOFENCE_RADIUS = { min: 20, max: 5000, default: 500 } as const;
export const MAX_BULK_ASSIGNMENT_USERS = 500;

/** Optional; null is allowed and means "remove the override" or "clear the value". */
const nullable = ValidateIf((_object, value) => value !== null && value !== undefined);

export function IsCalendarDate(): PropertyDecorator {
  return ValidateBy({
    name: 'isCalendarDate',
    validator: {
      validate: (value: unknown) => typeof value === 'string' && isCalendarDate(value),
      defaultMessage: () => `Use a date as YYYY-MM-DD, from ${DATE_RANGE.min} to ${DATE_RANGE.max}.`,
    },
  });
}

const LOCAL_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const LOCAL_TIME_MESSAGE = 'Use a 24-hour time as HH:mm, for example 09:30.';

function range(key: keyof typeof POLICY_LIMITS): { minimum: number; maximum: number } {
  return { minimum: POLICY_LIMITS[key].min, maximum: POLICY_LIMITS[key].max };
}

function policyInt(key: keyof typeof POLICY_LIMITS): PropertyDecorator {
  const { min, max } = POLICY_LIMITS[key];
  return (target, property) => {
    nullable(target, property);
    IsInt()(target, property);
    Min(min)(target, property);
    Max(max)(target, property);
  };
}

// ---------------------------------------------------------------- attendance policy

export class UpdateAttendancePolicyDto {
  @ApiPropertyOptional({ enum: OUTSIDE_FENCE_POLICIES, nullable: true, description: 'Punches outside every active geofence.' })
  @nullable
  @IsIn(OUTSIDE_FENCE_POLICIES)
  outsideFencePolicy?: OutsideFencePolicyValue | null;

  @ApiPropertyOptional({ nullable: true, type: Number, ...range('accuracyThresholdM'), description: 'Meters.' })
  @policyInt('accuracyThresholdM')
  accuracyThresholdM?: number | null;

  @ApiPropertyOptional({ nullable: true, type: Number, ...range('duplicatePunchWindowSeconds'), description: 'Seconds.' })
  @policyInt('duplicatePunchWindowSeconds')
  duplicatePunchWindowSeconds?: number | null;

  @ApiPropertyOptional({ nullable: true, type: Number, ...range('clockSkewLimitMinutes'), description: 'Minutes.' })
  @policyInt('clockSkewLimitMinutes')
  clockSkewLimitMinutes?: number | null;

  @ApiPropertyOptional({ nullable: true, type: Number, ...range('impossibleTravelKmh'), description: 'km/h.' })
  @policyInt('impossibleTravelKmh')
  impossibleTravelKmh?: number | null;

  @ApiPropertyOptional({ nullable: true, type: Number, ...range('regularizationWindowDays'), description: 'Days.' })
  @policyInt('regularizationWindowDays')
  regularizationWindowDays?: number | null;

  @ApiPropertyOptional({
    nullable: true,
    type: Number,
    ...range('dayCloseBufferMinutes'),
    description: 'Minutes after the shift end before a day closes; the day never closes before local midnight.',
  })
  @policyInt('dayCloseBufferMinutes')
  dayCloseBufferMinutes?: number | null;

  @ApiPropertyOptional({ nullable: true, type: Boolean })
  @nullable
  @IsBoolean()
  selfieRequired?: boolean | null;
}

export class AttendancePolicyValues {
  @ApiProperty({ enum: OUTSIDE_FENCE_POLICIES })
  outsideFencePolicy: OutsideFencePolicyValue;

  @ApiProperty({ description: 'Meters.' })
  accuracyThresholdM: number;

  @ApiProperty({ description: 'Seconds.' })
  duplicatePunchWindowSeconds: number;

  @ApiProperty({ description: 'Minutes.' })
  clockSkewLimitMinutes: number;

  @ApiProperty({ description: 'km/h.' })
  impossibleTravelKmh: number;

  @ApiProperty({ description: 'Days.' })
  regularizationWindowDays: number;

  @ApiProperty({ description: 'Minutes.' })
  dayCloseBufferMinutes: number;

  @ApiProperty()
  selfieRequired: boolean;
}

export class AttendancePolicyOverrideValues {
  @ApiPropertyOptional({ enum: OUTSIDE_FENCE_POLICIES })
  outsideFencePolicy?: OutsideFencePolicyValue;

  @ApiPropertyOptional()
  accuracyThresholdM?: number;

  @ApiPropertyOptional()
  duplicatePunchWindowSeconds?: number;

  @ApiPropertyOptional()
  clockSkewLimitMinutes?: number;

  @ApiPropertyOptional()
  impossibleTravelKmh?: number;

  @ApiPropertyOptional()
  regularizationWindowDays?: number;

  @ApiPropertyOptional()
  dayCloseBufferMinutes?: number;

  @ApiPropertyOptional()
  selfieRequired?: boolean;
}

export class TenantAttendancePolicyResponse {
  @ApiProperty({ type: AttendancePolicyValues, description: 'Deployment defaults (Section 8.3 and the environment).' })
  defaults: AttendancePolicyValues;

  @ApiProperty({ type: AttendancePolicyOverrideValues, description: 'Values the tenant set. Absent keys use the default.' })
  overrides: AttendancePolicyOverrideValues;

  @ApiProperty({ type: AttendancePolicyValues, description: 'What applies at a site with no overrides of its own.' })
  effective: AttendancePolicyValues;
}

export class SiteAttendancePolicyResponse {
  @ApiProperty({ format: 'uuid' })
  siteId: string;

  @ApiProperty({ type: AttendancePolicyValues, description: 'The tenant-level policy the site starts from.' })
  tenant: AttendancePolicyValues;

  @ApiProperty({ type: AttendancePolicyOverrideValues, description: 'Values set for this site. Absent keys use the tenant policy.' })
  overrides: AttendancePolicyOverrideValues;

  @ApiProperty({ type: AttendancePolicyValues, description: 'What applies to punches at this site.' })
  effective: AttendancePolicyValues;
}

// ---------------------------------------------------------------- geofences

export class GeoPointDto {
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
}

export class CreateGeofenceDto {
  @ApiProperty({ example: 'Main gate' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiProperty({ type: GeoPointDto, description: 'Stored to 6 decimal places (about 11 cm).' })
  @IsNotEmptyObject()
  @ValidateNested()
  @Type(() => GeoPointDto)
  center: GeoPointDto;

  @ApiPropertyOptional({ minimum: GEOFENCE_RADIUS.min, maximum: GEOFENCE_RADIUS.max, default: GEOFENCE_RADIUS.default })
  @IsOptional()
  @IsInt()
  @Min(GEOFENCE_RADIUS.min)
  @Max(GEOFENCE_RADIUS.max)
  radiusM?: number;
}

export class UpdateGeofenceDto {
  @ApiPropertyOptional({ example: 'Main gate' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ type: GeoPointDto })
  @IsOptional()
  @IsNotEmptyObject()
  @ValidateNested()
  @Type(() => GeoPointDto)
  center?: GeoPointDto;

  @ApiPropertyOptional({ minimum: GEOFENCE_RADIUS.min, maximum: GEOFENCE_RADIUS.max })
  @IsOptional()
  @IsInt()
  @Min(GEOFENCE_RADIUS.min)
  @Max(GEOFENCE_RADIUS.max)
  radiusM?: number;
}

export class ListGeofencesQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'Only active, or only deactivated, geofences.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  active?: 'true' | 'false';
}

export class GeofenceResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  siteId: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: GeoPointResponse })
  center: GeoPointResponse;

  @ApiProperty({ description: 'Meters.' })
  radiusM: number;

  @ApiProperty()
  active: boolean;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

// ---------------------------------------------------------------- shifts

export class CreateShiftDto {
  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Omit or use null for fixed. Zero allows any start. Positive minutes from startTime to latest start. End minus start minus unpaid break sets the work target.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  flexWindowMinutes?: number | null;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  halfDayPercent?: number;

  @ApiProperty({ example: 'General' })
  @IsString()
  @Length(1, 100)
  name: string;

  @ApiProperty({ example: '09:00', description: 'Local time at the site, 24-hour.' })
  @Matches(LOCAL_TIME, { message: LOCAL_TIME_MESSAGE })
  startTime: string;

  @ApiProperty({ example: '18:00', description: 'At or before startTime means the shift ends the next day (overnight).' })
  @Matches(LOCAL_TIME, { message: LOCAL_TIME_MESSAGE })
  endTime: string;

  @ApiPropertyOptional({ default: 0, minimum: 0, description: 'Unpaid break, minutes. Shorter than the shift.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SHIFT_MINUTES)
  breakMinutes?: number;

  @ApiPropertyOptional({ default: 0, minimum: 0, maximum: MAX_GRACE_MINUTES, description: 'Minutes after the start before a punch is late.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_GRACE_MINUTES)
  graceMinutes?: number;

  @ApiProperty({ enum: WEEKDAYS, isArray: true, example: ['MON', 'TUE', 'WED', 'THU', 'FRI'] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @ArrayUnique()
  @IsIn(WEEKDAYS, { each: true })
  workingDays: WeekdayValue[];

  @ApiPropertyOptional({
    default: 0,
    minimum: 0,
    maximum: MAX_OVERTIME_THRESHOLD_MINUTES,
    description: 'Minutes worked beyond the shift before overtime counts. 0 counts any extra minute.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_OVERTIME_THRESHOLD_MINUTES)
  overtimeThresholdMinutes?: number;
}

export class UpdateShiftDto {
  @ApiPropertyOptional({ type: Number, nullable: true, description: 'Omit or use null for fixed. Zero allows any start. Positive minutes from startTime to latest start. End minus start minus unpaid break sets the work target.' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1439)
  flexWindowMinutes?: number | null;

  @ApiPropertyOptional({ default: 50 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100)
  halfDayPercent?: number;

  @ApiPropertyOptional({ example: 'General' })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  name?: string;

  @ApiPropertyOptional({ example: '09:00' })
  @IsOptional()
  @Matches(LOCAL_TIME, { message: LOCAL_TIME_MESSAGE })
  startTime?: string;

  @ApiPropertyOptional({ example: '18:00' })
  @IsOptional()
  @Matches(LOCAL_TIME, { message: LOCAL_TIME_MESSAGE })
  endTime?: string;

  @ApiPropertyOptional({ minimum: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_SHIFT_MINUTES)
  breakMinutes?: number;

  @ApiPropertyOptional({ minimum: 0, maximum: MAX_GRACE_MINUTES })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_GRACE_MINUTES)
  graceMinutes?: number;

  @ApiPropertyOptional({ enum: WEEKDAYS, isArray: true })
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(7)
  @ArrayUnique()
  @IsIn(WEEKDAYS, { each: true })
  workingDays?: WeekdayValue[];

  @ApiPropertyOptional({ minimum: 0, maximum: MAX_OVERTIME_THRESHOLD_MINUTES })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_OVERTIME_THRESHOLD_MINUTES)
  overtimeThresholdMinutes?: number;
}

export class ShiftResponse {
  @ApiProperty({ type: Number, nullable: true })
  flexWindowMinutes: number | null;

  @ApiProperty()
  halfDayPercent: number;

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ example: '09:00' })
  startTime: string;

  @ApiProperty({ example: '18:00' })
  endTime: string;

  @ApiProperty({ description: 'The shift ends the next day.' })
  overnight: boolean;

  @ApiProperty({ description: 'From start to end, break included.' })
  durationMinutes: number;

  @ApiProperty()
  breakMinutes: number;

  @ApiProperty()
  graceMinutes: number;

  @ApiProperty({ enum: WEEKDAYS, isArray: true })
  workingDays: WeekdayValue[];

  @ApiProperty()
  overtimeThresholdMinutes: number;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

// ---------------------------------------------------------------- shift assignments

export class CreateShiftAssignmentDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  userId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  shiftId: string;

  @ApiProperty({ format: 'date', example: '2027-01-01', description: 'First working date, local to the site.' })
  @IsCalendarDate()
  effectiveFrom: string;

  @ApiPropertyOptional({ format: 'date', nullable: true, type: String, description: 'Last date, inclusive. Empty for open-ended.' })
  @nullable
  @IsCalendarDate()
  effectiveTo?: string | null;
}

export class BulkShiftAssignmentDto {
  @ApiProperty({ format: 'uuid', isArray: true, maxItems: MAX_BULK_ASSIGNMENT_USERS, description: 'All are assigned, or none.' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(MAX_BULK_ASSIGNMENT_USERS)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  userIds: string[];

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  shiftId: string;

  @ApiProperty({ format: 'date', example: '2027-01-01' })
  @IsCalendarDate()
  effectiveFrom: string;

  @ApiPropertyOptional({ format: 'date', nullable: true, type: String })
  @nullable
  @IsCalendarDate()
  effectiveTo?: string | null;
}

export class UpdateShiftAssignmentDto {
  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsCalendarDate()
  effectiveFrom?: string;

  @ApiPropertyOptional({ format: 'date', nullable: true, type: String, description: 'null makes it open-ended.' })
  @nullable
  @IsCalendarDate()
  effectiveTo?: string | null;
}

export class ListShiftAssignmentsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  userId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  shiftId?: string;

  @ApiPropertyOptional({ format: 'date', description: 'Only assignments in effect on this date.' })
  @IsOptional()
  @IsCalendarDate()
  activeOn?: string;
}

export class ShiftAssignmentResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ format: 'uuid' })
  shiftId: string;

  @ApiProperty({ format: 'date', example: '2027-01-01' })
  effectiveFrom: string;

  @ApiProperty({ format: 'date', nullable: true, type: String })
  effectiveTo: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

export class BulkShiftAssignmentResponse {
  @ApiProperty()
  createdCount: number;

  @ApiProperty({ type: [ShiftAssignmentResponse] })
  assignments: ShiftAssignmentResponse[];
}

// ---------------------------------------------------------------- holidays

export class CreateHolidayDto {
  @ApiProperty({ example: 'Republic Day' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiProperty({ format: 'date', example: '2027-01-26', description: 'A calendar date, with no time or timezone.' })
  @IsCalendarDate()
  date: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Empty for a tenant-wide holiday.' })
  @nullable
  @IsUUID()
  siteId?: string | null;
}

export class UpdateHolidayDto {
  @ApiPropertyOptional({ example: 'Republic Day' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsCalendarDate()
  date?: string;
}

export class ListHolidaysQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only this site’s holidays. Tenant-wide holidays are listed too unless siteOnly.' })
  @IsOptional()
  @IsUUID()
  siteId?: string;

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'With siteId: leave out tenant-wide holidays.' })
  @IsOptional()
  @IsIn(['true', 'false'])
  siteOnly?: 'true' | 'false';

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @ApiPropertyOptional({ format: 'date' })
  @IsOptional()
  @IsCalendarDate()
  to?: string;
}

export class HolidayResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'null: every site.' })
  siteId: string | null;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'date', example: '2027-01-26' })
  date: string;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

// ---------------------------------------------------------------- pages

const NEXT_CURSOR = { nullable: true, type: String, description: 'Pass as cursor for the next page; null on the last page.' };

export class GeofencePage {
  @ApiProperty({ type: [GeofenceResponse] })
  items: GeofenceResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class ShiftPage {
  @ApiProperty({ type: [ShiftResponse] })
  items: ShiftResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class ShiftAssignmentPage {
  @ApiProperty({ type: [ShiftAssignmentResponse] })
  items: ShiftAssignmentResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class HolidayPage {
  @ApiProperty({ type: [HolidayResponse] })
  items: HolidayResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}
