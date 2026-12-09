import { IsIn, IsOptional, IsString, IsUUID, MaxLength, Matches } from 'class-validator';
import { PageQueryDto } from '../common/pagination.js';
import { IsCalendarDate } from '../attendance/attendance.dto.js';

export class AuditQueryDto extends PageQueryDto {
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @IsOptional()
  @IsCalendarDate()
  to?: string;

  @IsOptional()
  @IsUUID()
  actorId?: string;

  @IsOptional()
  @IsIn(['USER', 'SYSTEM', 'API_KEY'])
  actorType?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9_.-]{1,99}$/)
  action?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9]{0,79}$/)
  entityType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  entityId?: string;
}

export class CreateAuditExportDto {
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @IsOptional()
  @IsCalendarDate()
  to?: string;

  @IsOptional()
  @IsUUID()
  actorId?: string;

  @IsOptional()
  @IsIn(['USER', 'SYSTEM', 'API_KEY'])
  actorType?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[a-z][a-z0-9_.-]{1,99}$/)
  action?: string;

  @IsOptional()
  @IsString()
  @Matches(/^[A-Za-z][A-Za-z0-9]{0,79}$/)
  entityType?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  entityId?: string;
}
