import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsOptional, IsString, IsUUID, Length, MaxLength, ValidateBy, ValidateIf } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { isIanaTimezone } from '../common/timezone.js';

function IsIanaTimezone(): PropertyDecorator {
  return ValidateBy({
    name: 'isIanaTimezone',
    validator: {
      validate: (value: unknown) => typeof value === 'string' && isIanaTimezone(value),
      defaultMessage: () => 'Use an IANA timezone, for example Asia/Kolkata.',
    },
  });
}

/** Optional in the body; null clears the value. */
function NullableUuid(): PropertyDecorator {
  return (target, key) => {
    ValidateIf((_object, value) => value !== null && value !== undefined)(target, key);
    IsUUID()(target, key);
  };
}

// ---------------------------------------------------------------- requests

export class CreateLegalEntityDto {
  @ApiProperty({ example: 'Acme Logistics Pvt Ltd' })
  @IsString()
  @Length(1, 200)
  name: string;
}

export class UpdateLegalEntityDto {
  @ApiPropertyOptional({ example: 'Acme Logistics Pvt Ltd' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;
}

export class CreateSiteDto {
  @ApiProperty({ example: 'Pune warehouse' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiProperty({ example: 'Asia/Kolkata', description: 'IANA timezone. Work dates at the site are computed in it.' })
  @IsIanaTimezone()
  timezone: string;

  @ApiPropertyOptional({ example: 'Plot 12, Chakan MIDC, Pune', nullable: true, type: String })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String })
  @NullableUuid()
  legalEntityId?: string | null;
}

export class UpdateSiteDto {
  @ApiPropertyOptional({ example: 'Pune warehouse' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ example: 'Asia/Kolkata' })
  @IsOptional()
  @IsIanaTimezone()
  timezone?: string;

  @ApiPropertyOptional({ nullable: true, type: String })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  address?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Moving a site needs org:write at tenant scope.' })
  @NullableUuid()
  legalEntityId?: string | null;
}

export class CreateDepartmentDto {
  @ApiProperty({ example: 'Operations' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Parent department; empty for a top-level one.' })
  @NullableUuid()
  parentId?: string | null;
}

export class UpdateDepartmentDto {
  @ApiPropertyOptional({ example: 'Operations' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Moving a department needs org:write at tenant scope.' })
  @NullableUuid()
  parentId?: string | null;
}

export class CreateTeamDto {
  @ApiProperty({ example: 'Inbound' })
  @IsString()
  @Length(1, 200)
  name: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String })
  @NullableUuid()
  departmentId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'An active user in the tenant.' })
  @NullableUuid()
  managerId?: string | null;
}

export class UpdateTeamDto {
  @ApiPropertyOptional({ example: 'Inbound' })
  @IsOptional()
  @IsString()
  @Length(1, 200)
  name?: string;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'Moving a team needs org:write at tenant scope.' })
  @NullableUuid()
  departmentId?: string | null;

  @ApiPropertyOptional({ format: 'uuid', nullable: true, type: String, description: 'An active user in the tenant.' })
  @NullableUuid()
  managerId?: string | null;
}

export class ListSitesQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only sites of this legal entity.' })
  @IsOptional()
  @IsUUID()
  legalEntityId?: string;
}

export class ListDepartmentsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only direct subdepartments of this department.' })
  @IsOptional()
  @IsUUID()
  parentId?: string;
}

export class ListTeamsQueryDto extends PageQueryDto {
  @ApiPropertyOptional({ format: 'uuid', description: 'Only teams of this department.' })
  @IsOptional()
  @IsUUID()
  departmentId?: string;
}

// ---------------------------------------------------------------- responses

export class LegalEntityResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

export class SiteResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  legalEntityId: string | null;

  @ApiProperty({ nullable: true, type: String })
  address: string | null;

  @ApiProperty({ example: 'Asia/Kolkata' })
  timezone: string;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

export class DepartmentResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  parentId: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

export class TeamResponse {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  departmentId: string | null;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  managerId: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt: Date;
}

const NEXT_CURSOR = { nullable: true, type: String, description: 'Pass as cursor for the next page; null on the last page.' };

export class LegalEntityPage {
  @ApiProperty({ type: [LegalEntityResponse] })
  items: LegalEntityResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class SitePage {
  @ApiProperty({ type: [SiteResponse] })
  items: SiteResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class DepartmentPage {
  @ApiProperty({ type: [DepartmentResponse] })
  items: DepartmentResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class TeamPage {
  @ApiProperty({ type: [TeamResponse] })
  items: TeamResponse[];

  @ApiProperty(NEXT_CURSOR)
  nextCursor: string | null;
}

export class OrgTreeSite {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ example: 'Asia/Kolkata' })
  timezone: string;
}

export class OrgTreeTeam {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  managerId: string | null;
}

export class OrgTreeLegalEntity {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: [OrgTreeSite] })
  sites: OrgTreeSite[];
}

export class OrgTreeDepartment {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  name: string;

  @ApiProperty({ type: () => [OrgTreeDepartment], description: 'Subdepartments.' })
  departments: OrgTreeDepartment[];

  @ApiProperty({ type: [OrgTreeTeam] })
  teams: OrgTreeTeam[];
}

export class OrgTreeResponse {
  @ApiProperty({ type: [OrgTreeLegalEntity] })
  legalEntities: OrgTreeLegalEntity[];

  @ApiProperty({ type: [OrgTreeSite], description: 'Visible sites whose legal entity is not visible, or that have none.' })
  sites: OrgTreeSite[];

  @ApiProperty({ type: [OrgTreeDepartment], description: 'Visible departments whose parent is not visible, or that have none.' })
  departments: OrgTreeDepartment[];

  @ApiProperty({ type: [OrgTreeTeam], description: 'Visible teams whose department is not visible, or that have none.' })
  teams: OrgTreeTeam[];
}
