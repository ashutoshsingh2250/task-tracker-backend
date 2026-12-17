import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';

export class SessionPolicyDto {
  @ApiPropertyOptional({ minimum: 5, maximum: 1440 })
  @IsOptional()
  @IsInt()
  @Min(5)
  @Max(1440)
  idleMinutes?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 720 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  absoluteHours?: number;

  @ApiPropertyOptional({ minimum: 1, maximum: 50 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  maxConcurrent?: number;
}

export class UpdateTenantSettingsDto {
  @ApiPropertyOptional({ example: 'Asia/Kolkata' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  timezone?: string;

  @ApiPropertyOptional({ enum: ['en', 'hi'] })
  @IsOptional()
  @IsIn(['en', 'hi'])
  locale?: string;

  @ApiPropertyOptional({ nullable: true, type: String, example: '#2F6B55' })
  @IsOptional()
  @IsString()
  @Matches(/^#[0-9a-fA-F]{6}$/)
  accent?: string | null;

  @ApiPropertyOptional({ nullable: true, type: String, description: 'A logo key returned by POST /admin/tenant-settings/logo-upload.' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  logoKey?: string | null;

  @ApiPropertyOptional({ type: SessionPolicyDto })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SessionPolicyDto)
  session?: SessionPolicyDto;
}

export class TenantLogoUploadDto {
  @ApiProperty({ enum: ['image/png', 'image/jpeg', 'image/webp'] })
  @IsString()
  @IsIn(['image/png', 'image/jpeg', 'image/webp'])
  contentType!: string;

  @ApiProperty({ minimum: 1, maximum: 2097152 })
  @IsInt()
  @Min(1)
  @Max(2097152)
  sizeBytes!: number;
}

export class TenantSettingsResponse {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() timezone!: string;
  @ApiProperty({ enum: ['en', 'hi'] }) locale!: string;
  @ApiProperty({ type: Object }) branding!: { accent: string | null; logoKey: string | null };
  @ApiProperty({ type: Object }) passwordPolicy!: { minLength: 12; maxLength: 128; disallowEmail: true };
  @ApiProperty({ type: SessionPolicyDto }) sessionPolicy!: SessionPolicyDto;
}

export class TenantLogoUploadResponse {
  @ApiProperty() key!: string;
  @ApiProperty() uploadUrl!: string;
  @ApiProperty({ enum: ['PUT'] }) method!: 'PUT';
  @ApiProperty({ type: Object }) headers!: Record<string, string>;
  @ApiProperty() maxBytes!: number;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}
