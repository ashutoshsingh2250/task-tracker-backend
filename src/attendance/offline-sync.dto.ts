import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { MAX_REPORTED_ACCURACY_M, AttendanceDayResponse, PunchRecordResponse } from './punch.dto.js';

/** The queued punch: the POST /punch body without clientTime (docs/API.md, "Offline queue contract"). */
export class OfflinePunchDto {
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

  @ApiProperty({ minimum: 0, maximum: MAX_REPORTED_ACCURACY_M, description: 'The fix accuracy the device reported, in metres.' })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_REPORTED_ACCURACY_M)
  accuracyM: number;

  @ApiPropertyOptional({ description: 'The key from POST /attendance/selfie-uploads, when the policy requires one.' })
  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z0-9/._-]{1,200}$/, { message: 'Use the key returned for the upload.' })
  selfieKey?: string;
}

/** The device that captured the punch. The signature is untrusted input: evidence for review only, never a basis for acceptance. */
export class OfflineDeviceDto {
  @ApiProperty({ example: 'pwa-3f9c2a' })
  @IsString()
  @Matches(/^[A-Za-z0-9._:-]{1,128}$/, { message: 'Use up to 128 letters, digits, and . _ : -' })
  deviceId: string;

  @ApiProperty({ description: 'Increases by one per punch captured on this device, so gaps and reordering are visible.' })
  @IsInt()
  @Min(0)
  sequence: number;

  @ApiProperty({ description: 'A base64url signature over the canonical item. Recorded, never trusted.' })
  @IsString()
  signature: string;
}

/** One queued punch, as the PWA stored it before it could send it. */
export class OfflineSyncItemDto {
  @ApiProperty({ format: 'uuid', description: 'Generated when the punch was captured and never changed, so a retry or replay resolves to one punch.' })
  @IsUUID()
  idempotencyKey: string;

  @ApiProperty({ type: OfflinePunchDto })
  @ValidateNested()
  @Type(() => OfflinePunchDto)
  punch: OfflinePunchDto;

  @ApiProperty({ example: '2026-12-05T09:02:11.481+05:30', description: 'The device clock at capture, with its offset. Recorded as the punch clientTime.' })
  @IsISO8601({ strict: true, strictSeparator: true })
  @Matches(/(Z|[+-]\d{2}:\d{2})$/, { message: 'Include the offset, for example +05:30 or Z.' })
  capturedAt: string;

  @ApiPropertyOptional({ type: OfflineDeviceDto })
  @IsOptional()
  @ValidateNested()
  @Type(() => OfflineDeviceDto)
  device?: OfflineDeviceDto;
}

export class OfflineSyncDto {
  @ApiProperty({ type: [OfflineSyncItemDto], description: 'Synced oldest first; one refused item does not block the rest.' })
  @IsArray()
  @ArrayNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => OfflineSyncItemDto)
  items: OfflineSyncItemDto[];
}

/** A refused item's Problem Details (RFC 9457), carried inline so the caller can act on it. */
export interface OfflineSyncItemError {
  /** For example urn:task-tracker:problem:offline-sync-item-too-old. */
  type: string;
  title: string;
  status: number;
  detail?: string;
  [key: string]: unknown;
}
/** The per-item outcome: the punch and the recomputed day, or the Problem Details of a refusal. */
export class OfflineSyncItemResult {
  @ApiProperty({ format: 'uuid' })
  idempotencyKey: string;

  @ApiProperty({ description: 'True when a punch with this idempotency key was already stored, so this is a replay.' })
  replayed: boolean;

  @ApiPropertyOptional({ type: PunchRecordResponse, description: 'The synced punch; absent when the item was refused.' })
  punch?: PunchRecordResponse;

  @ApiPropertyOptional({ type: AttendanceDayResponse, nullable: true, description: 'The day as computed now; absent when the item was refused.' })
  day?: AttendanceDayResponse | null;

  @ApiPropertyOptional({ description: 'Set when this item was refused; absent on success. Carries the RFC 9457 Problem Details of the refusal.' })
  error?: OfflineSyncItemError;
}

export class OfflineSyncResponse {
  @ApiProperty({ type: [OfflineSyncItemResult] })
  results: OfflineSyncItemResult[];
}

