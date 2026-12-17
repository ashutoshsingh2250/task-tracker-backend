import { ParseUUIDPipe } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayUnique,
  IsArray,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { RequestValidationError } from '../common/problems.js';
import { RoleScope } from '../generated/prisma/enums.js';
import { type Permission, PERMISSIONS } from './permissions.js';

const UNKNOWN_PERMISSION = `Use permission keys from the catalog: ${PERMISSIONS.join(', ')}.`;

/** A route parameter that must be a UUID, reported as Problem Details like body fields. */
export function uuidParam(field: string): ParseUUIDPipe {
  return new ParseUUIDPipe({
    exceptionFactory: () => new RequestValidationError([{ field, messages: ['Must be a UUID.'] }]),
  });
}

export class CreateRoleDto {
  @ApiProperty({ example: 'Shift supervisor' })
  @IsString()
  @Length(1, 100)
  name: string;

  @ApiPropertyOptional({ example: 'Approves attendance for one site.', nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @ApiProperty({ enum: PERMISSIONS, isArray: true })
  @IsArray()
  @ArrayUnique()
  @IsIn(PERMISSIONS, { each: true, message: UNKNOWN_PERMISSION })
  permissions: Permission[];
}

export class UpdateRoleDto {
  @ApiPropertyOptional({ example: 'Shift supervisor' })
  @IsOptional()
  @IsString()
  @Length(1, 100)
  name?: string;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string | null;

  @ApiPropertyOptional({ enum: PERMISSIONS, isArray: true, description: 'Replaces the role’s permissions.' })
  @IsOptional()
  @IsArray()
  @ArrayUnique()
  @IsIn(PERMISSIONS, { each: true, message: UNKNOWN_PERMISSION })
  permissions?: Permission[];
}

export class CreateRoleAssignmentDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  userId: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  roleId: string;

  @ApiProperty({ enum: RoleScope, enumName: 'RoleScope' })
  @IsEnum(RoleScope)
  scope: RoleScope;

  @ApiPropertyOptional({
    format: 'uuid',
    nullable: true,
    description: 'Legal entity, site, department, or team id. Empty for TENANT, SELF, and REPORTS.',
  })
  @ValidateIf((_object, value) => value !== null && value !== undefined)
  @IsUUID()
  scopeId?: string | null;
}

export class RoleResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ nullable: true, type: String })
  description: string | null;

  @ApiProperty({ description: 'System roles are seeded per tenant and cannot be changed.' })
  isSystem: boolean;

  @ApiProperty({ nullable: true, type: String, example: 'TENANT_ADMIN' })
  systemKey: string | null;

  @ApiProperty({ enum: PERMISSIONS, isArray: true })
  permissions: string[];
}

export class PermissionCatalogResponse {
  @ApiProperty({ enum: PERMISSIONS, isArray: true })
  permissions: string[];
}

export class RoleAssignmentResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ type: RoleResponse })
  role: RoleResponse;

  @ApiProperty({ enum: RoleScope, enumName: 'RoleScope' })
  scope: RoleScope;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  scopeId: string | null;
}

export class AccountActionResponse {
  @ApiProperty({ enum: ['unlocked', 'not-locked', 'reset', 'not-enrolled'] })
  result: 'unlocked' | 'not-locked' | 'reset' | 'not-enrolled';
}

export class EffectiveGrantResponse {
  @ApiProperty({ format: 'uuid' })
  roleId: string;

  @ApiProperty()
  roleName: string;

  @ApiProperty({ nullable: true, type: String })
  systemKey: string | null;

  @ApiProperty({ enum: RoleScope, enumName: 'RoleScope' })
  scope: RoleScope;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  scopeId: string | null;

  @ApiProperty({ enum: PERMISSIONS, isArray: true })
  permissions: string[];
}

export class MeResponse {
  @ApiProperty({ format: 'uuid' })
  userId: string;

  @ApiProperty({ format: 'uuid' })
  tenantId: string;

  @ApiProperty({ description: 'Display name of the authenticated user’s tenant.' })
  tenantName: string;

  @ApiProperty()
  name: string;

  @ApiProperty()
  email: string;

  @ApiProperty({ description: 'Whether the signed-in user has enrolled in TOTP multi-factor authentication.' })
  mfaEnabled: boolean;

  @ApiProperty({
    enum: PERMISSIONS,
    isArray: true,
    description: 'Every permission the user holds at some scope. For UI hints only; the server checks each request.',
  })
  permissions: string[];

  @ApiProperty({ type: [EffectiveGrantResponse] })
  grants: EffectiveGrantResponse[];
}
