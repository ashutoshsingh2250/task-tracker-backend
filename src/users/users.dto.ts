import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsEnum, IsIn, Matches, IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { UserStatus } from '../generated/prisma/enums.js';
import { LOCALES } from './user-fields.js';

/** Long enough for every valid value; the service applies the exact rules (user-fields.ts). */
const MAX_INPUT = 300;

const definedOnly = (_object: unknown, value: unknown) => value !== undefined;
const presentOnly = (_object: unknown, value: unknown) => value !== undefined && value !== null;

class ProfileShiftDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Assign this shift with attendance:configure.' })
  @ValidateIf(definedOnly)
  @IsUUID()
  shiftId?: string;

  @ApiPropertyOptional({ format: 'date', description: 'First work date for shiftId.' })
  @ValidateIf(definedOnly)
  @IsString()
  @MaxLength(10)
  effectiveFrom?: string;
}

export class CreateUserDto extends ProfileShiftDto {
  @ApiProperty({ example: 'new.person@example.com', description: 'Stored lowercased; unique in the tenant.' })
  @IsString()
  @MaxLength(MAX_INPUT)
  email: string;

  @ApiProperty({ example: 'New Person', description: '1 to 200 characters.' })
  @IsString()
  @MaxLength(MAX_INPUT)
  name: string;

  @ApiPropertyOptional({ example: 'EMP-0042', nullable: true, description: 'Unique in the tenant.' })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  employeeCode?: string | null;

  @ApiPropertyOptional({ example: '+919876543210', nullable: true, description: 'E.164. Unique in the tenant.' })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  phone?: string | null;

  @ApiPropertyOptional({ enum: LOCALES, default: 'en' })
  @IsOptional()
  @IsIn(LOCALES)
  locale?: string;

  @ApiPropertyOptional({ example: 'Asia/Kolkata', nullable: true, description: 'IANA. Empty: the site timezone applies.' })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  timezone?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  siteId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  departmentId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  teamId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, description: 'An active user. Not the user themselves; no loops.' })
  @ValidateIf(presentOnly)
  @IsUUID()
  managerId?: string | null;
}

/** Status changes go through deactivate and reactivate. Roles go through the admin role endpoints. */
export class UpdateUserDto extends ProfileShiftDto {
  @ApiPropertyOptional({ example: 'new.person@example.com' })
  @ValidateIf(definedOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  email?: string;

  @ApiPropertyOptional({ example: 'New Person' })
  @ValidateIf(definedOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  name?: string;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  employeeCode?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  phone?: string | null;

  @ApiPropertyOptional({ enum: LOCALES })
  @ValidateIf(definedOnly)
  @IsIn(LOCALES)
  locale?: string;

  @ApiPropertyOptional({ nullable: true })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  timezone?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  siteId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  departmentId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  teamId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true })
  @ValidateIf(presentOnly)
  @IsUUID()
  managerId?: string | null;
}

/** Only these four. Anything else (email, status, placement, roles) is rejected with 400. */
export class UpdateMeDto {
  @ApiPropertyOptional({ example: 'New Person' })
  @ValidateIf(definedOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  name?: string;

  @ApiPropertyOptional({ example: '+919876543210', nullable: true })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  phone?: string | null;

  @ApiPropertyOptional({ enum: LOCALES })
  @ValidateIf(definedOnly)
  @IsIn(LOCALES)
  locale?: string;

  @ApiPropertyOptional({ example: 'Asia/Kolkata', nullable: true })
  @ValidateIf(presentOnly)
  @IsString()
  @MaxLength(MAX_INPUT)
  timezone?: string | null;
}

export class ListUsersQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: 'Current shift UUID or unassigned, within attendance read scope.' })
  @IsOptional()
  @Matches(/^(?:unassigned|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i)
  shift?: string;

  @ApiPropertyOptional({ enum: UserStatus, enumName: 'UserStatus' })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  siteId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Matches only users whose full profile you can see.' })
  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID()
  teamId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: 'Matches only users whose full profile you can see, or your own reports.' })
  @IsOptional()
  @IsUUID()
  managerId?: string;

  @ApiPropertyOptional({ description: 'Part of the name or employee code, or of the email for full profiles.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class DirectoryQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ description: 'Part of the display name.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

export class DeactivateUserDto {
  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: 'An active user who takes over the direct reports. Required while the user has active or invited reports.',
  })
  @ValidateIf(presentOnly)
  @IsUUID()
  reassignReportsTo?: string | null;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: 'An active user who becomes the manager of the teams the user manages. Required while the user manages a live team.',
  })
  @ValidateIf(presentOnly)
  @IsUUID()
  reassignTeamsTo?: string | null;
}

export class ApplyImportDto {
  @ApiProperty({ format: 'uuid', description: 'The planId from the dry run of the same file.' })
  @IsUUID()
  planId: string;
}

export class UnitRefResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;
}

/** view tells which projection this is. Fields marked "full" are absent from the limited projection. */
export class CurrentShiftResponse extends UnitRefResponse {
  @ApiProperty()
  startMinute: number;

  @ApiProperty()
  endMinute: number;
}

export class UserResponse {
  @ApiPropertyOptional({ type: CurrentShiftResponse, nullable: true, description: 'Current work date, list only and only in attendance read scope.' })
  currentShift?: CurrentShiftResponse | null;

  @ApiProperty({ enum: ['full', 'limited'] })
  view: 'full' | 'limited';

  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  employeeCode: string | null;

  @ApiProperty({ enum: UserStatus, enumName: 'UserStatus' })
  status: UserStatus;

  @ApiProperty({ type: UnitRefResponse, nullable: true, description: 'Absent when deactivated.' })
  site: UnitRefResponse | null;

  @ApiProperty({ type: UnitRefResponse, nullable: true, description: 'Absent when deactivated.' })
  team: UnitRefResponse | null;

  @ApiPropertyOptional({ description: 'full' })
  email?: string;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'full' })
  phone?: string | null;

  @ApiPropertyOptional({ description: 'full' })
  locale?: string;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'full' })
  timezone?: string | null;

  @ApiPropertyOptional({ type: UnitRefResponse, nullable: true, description: 'full' })
  department?: UnitRefResponse | null;

  @ApiPropertyOptional({ type: UnitRefResponse, nullable: true, description: 'full' })
  manager?: UnitRefResponse | null;

  @ApiPropertyOptional({ description: 'full. False until an invited user sets a password.' })
  hasPassword?: boolean;

  @ApiPropertyOptional({ description: 'full' })
  locked?: boolean;

  @ApiPropertyOptional({ description: 'full' })
  mfaEnabled?: boolean;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'full' })
  consentVersion?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time', description: 'full' })
  consentAt?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, format: 'date-time', description: 'full. Invited users only.' })
  invitationExpiresAt?: string | null;

  @ApiPropertyOptional({ format: 'date-time', description: 'full' })
  createdAt?: string;

  @ApiPropertyOptional({ format: 'date-time', description: 'full' })
  updatedAt?: string;
}

export class UserPageResponse {
  @ApiProperty({ type: [UserResponse] })
  items: UserResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class DirectoryEntryResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;
}

export class DirectoryPageResponse {
  @ApiProperty({ type: [DirectoryEntryResponse] })
  items: DirectoryEntryResponse[];

  @ApiProperty({ nullable: true, type: String })
  nextCursor: string | null;
}

export class InvitationResponse {
  @ApiProperty({ format: 'date-time' })
  invitationExpiresAt: string;
}

export class GeoPointResponse {
  @ApiProperty({ example: 12.971599 })
  lat: number;

  @ApiProperty({ example: 77.594566 })
  lng: number;
}

export class MyGeofenceResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: GeoPointResponse })
  center: GeoPointResponse;

  @ApiProperty({ description: 'Meters.' })
  radiusM: number;
}

export class MySiteResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  address: string | null;

  @ApiProperty({ example: 'Asia/Kolkata' })
  timezone: string;
}

export class MyContextResponse {
  @ApiProperty({ type: MySiteResponse, nullable: true, description: 'Absent without a site, or when the site is deactivated.' })
  site: MySiteResponse | null;

  @ApiProperty({ type: UnitRefResponse, nullable: true, description: 'Absent without a team, or when the team is deactivated.' })
  team: UnitRefResponse | null;

  @ApiProperty({ nullable: true, type: String, description: 'The reporting manager’s display name.' })
  managerName: string | null;

  @ApiProperty({ type: [MyGeofenceResponse], description: 'The active geofences of the caller’s site.' })
  geofences: MyGeofenceResponse[];
}

export class MyProfileResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  email: string;

  @ApiProperty({ nullable: true, type: String })
  phone: string | null;

  @ApiProperty({ enum: LOCALES })
  locale: string;

  @ApiProperty({ nullable: true, type: String })
  timezone: string | null;
}

export class ImportRowErrorResponse {
  @ApiProperty({ description: 'Line in the file where the row starts. The header is line 1.' })
  row: number;

  @ApiProperty({ example: 'email' })
  column: string;

  @ApiProperty()
  message: string;
}

export class ImportPlanRowResponse {
  @ApiPropertyOptional({ type: UnitRefResponse })
  shift?: UnitRefResponse;

  @ApiPropertyOptional({ format: 'date' })
  effectiveFrom?: string;

  @ApiProperty()
  row: number;

  @ApiProperty()
  email: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: UnitRefResponse, nullable: true })
  site: UnitRefResponse | null;

  @ApiProperty({ type: UnitRefResponse, nullable: true })
  department: UnitRefResponse | null;

  @ApiProperty({ type: UnitRefResponse, nullable: true })
  team: UnitRefResponse | null;

  @ApiProperty({ type: UnitRefResponse, nullable: true })
  manager: UnitRefResponse | null;
}

export class ImportDryRunResponse {
  @ApiProperty({ format: 'uuid', nullable: true, type: String, description: 'Set only when every row is valid. Send it to apply.' })
  planId: string | null;

  @ApiProperty({ nullable: true, type: String, format: 'date-time' })
  planExpiresAt: string | null;

  @ApiProperty({ description: 'SHA-256 of the uploaded bytes, hex.' })
  fileSha256: string;

  @ApiProperty()
  rowCount: number;

  @ApiProperty({ type: [ImportRowErrorResponse] })
  errors: ImportRowErrorResponse[];

  @ApiProperty({ type: [ImportPlanRowResponse], description: 'The users the import would create, when there are no errors.' })
  plan: ImportPlanRowResponse[];
}

export class ImportApplyResponse {
  @ApiProperty({ format: 'uuid' })
  planId: string;

  @ApiProperty()
  createdCount: number;

  @ApiProperty({ type: [String], format: 'uuid' })
  userIds: string[];
}
