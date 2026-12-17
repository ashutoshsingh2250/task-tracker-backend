import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

// Format checks only. Policy checks (password length, email match) run in the service, after the account
// lookup, so that every login failure looks the same.
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SIX_DIGITS = /^\d{6}$/;
const SIX_DIGITS_MESSAGE = 'Enter the 6-digit code.';
const PASSWORD_INPUT_MAX = 1024;

export class LoginDto {
  @ApiProperty({ example: 'acme', description: 'Tenant slug from the sign-in URL (/t/<slug>/login).' })
  @IsString()
  @Matches(SLUG, { message: 'Enter a valid organization.' })
  tenantSlug: string;

  @ApiProperty({ example: 'asha@example.com', description: 'Email address or phone number.' })
  @IsString()
  @Length(1, 254)
  identifier: string;

  @ApiProperty({ format: 'password' })
  @IsString()
  @Length(1, PASSWORD_INPUT_MAX)
  password: string;
}

export class LoginResponse {
  @ApiProperty({ description: 'When true, the session can call only POST /auth/mfa/verify until verified.' })
  mfaRequired: boolean;
}

export class SessionResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ format: 'uuid' })
  tenantId: string;

  @ApiProperty({ format: 'uuid' })
  sessionId: string;

  @ApiProperty({ description: 'Whether the signed-in user accepted the attendance location consent.' })
  hasAttendanceConsent: boolean;
}

export class PasswordResetRequestDto {
  @ApiProperty({ example: 'acme' })
  @IsString()
  @Matches(SLUG, { message: 'Enter a valid organization.' })
  tenantSlug: string;

  @ApiProperty({ example: 'asha@example.com' })
  @IsString()
  @Length(1, 254)
  identifier: string;
}

export class PasswordResetConfirmDto extends PasswordResetRequestDto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @Matches(SIX_DIGITS, { message: SIX_DIGITS_MESSAGE })
  code: string;

  @ApiProperty({ format: 'password', minLength: 12, maxLength: 128 })
  @IsString()
  @MaxLength(PASSWORD_INPUT_MAX)
  newPassword: string;
}

export class MfaCodeDto {
  @ApiProperty({ example: '123456' })
  @IsString()
  @Matches(SIX_DIGITS, { message: SIX_DIGITS_MESSAGE })
  code: string;
}

export class MfaVerifyDto {
  @ApiPropertyOptional({ example: '123456', description: 'Code from the authenticator app. Send this or recoveryCode.' })
  @IsOptional()
  @IsString()
  @Matches(SIX_DIGITS, { message: SIX_DIGITS_MESSAGE })
  code?: string;

  @ApiPropertyOptional({ example: '3f9a1-0c2de-77b40-a1e95', description: 'Single-use recovery code.' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  recoveryCode?: string;
}

export class MfaEnrollmentResponse {
  @ApiProperty({ description: 'Base32 TOTP secret, for manual entry. Shown once.' })
  secret: string;

  @ApiProperty({ description: 'otpauth:// URI for a QR code.' })
  otpauthUri: string;
}

export class RecoveryCodesResponse {
  @ApiProperty({ type: [String], description: 'Single-use recovery codes. Shown once.' })
  recoveryCodes: string[];
}

export class ConsentDto {
  @ApiProperty({ example: '2026-12-01', description: 'Version of the consent text the user accepted.' })
  @IsString()
  @Matches(/^[A-Za-z0-9._-]{1,32}$/, { message: 'Enter a valid consent version.' })
  consentVersion: string;
}
