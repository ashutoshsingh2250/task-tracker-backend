import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { IsCalendarDate } from '../attendance/attendance.dto.js';
import { IsIn, IsInt, IsOptional, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { REPORT_TYPES } from './reports.catalog.js';
import { CreateScheduleDto, ReportQueryDto, EXPORT_FORMATS, ExportListItem, ExportStatusResponse, ReportView, ScheduleView, TodayResponse } from './reports.dto.js';
import { ReportsService, type TodayView } from './reports.service.js';

/** The report params: ids, dates, and enums only (never free text). */
export class ReportParamsDto {
  @IsOptional()
  @IsCalendarDate()
  from?: string;

  @IsOptional()
  @IsCalendarDate()
  to?: string;

  @IsOptional()
  @IsUUID()
  userId?: string;

  @IsOptional()
  @IsUUID()
  siteId?: string;

  @IsOptional()
  @IsInt()
  @Min(2000)
  @Max(2100)
  year?: number;
}

/** A report export request, in the request body. */
export class RequestExportDto {
  @IsIn([...REPORT_TYPES])
  type: string;

  @IsIn([...EXPORT_FORMATS])
  @MaxLength(4)
  format: string;

  @IsOptional()
  params?: ReportParamsDto;
}

/** Reports and exports (PROJECT_SPEC.md Section 8.8, deliverable 13). */
@ApiTags('reports')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @RequirePermission('reports:read')
  @Get('catalog')
  @ApiOkResponse({ description: 'The catalog of standard report types and their parameters.' })
  catalog(): { types: readonly string[] } {
    return this.reports.catalog();
  }

  @RequirePermission('reports:read')
  @Get('types/:type')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: ReportView, description: 'One standard report, read inline, in the caller\'s reports:read scope.' })
  @ApiBadRequestResponse({ description: 'validation-failed for a reversed or too-long window, a bad year, or a param the report does not know.' })
  @ApiForbiddenResponse({ description: 'reports:read is missing.' })
  @ApiNotFoundResponse({ description: 'unknown-report-type when the type is not a catalog key.' })
  read(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Param('type') type: string, @Query() query: ReportQueryDto): Promise<ReportView> {
    return this.reports.read(user, access, type, reportParams(query), query);
  }

  @RequirePermission('reports:export')
  @Get('exports')
  @ApiOkResponse({ type: [ExportListItem], description: 'The caller\'s exports, newest first.' })
  listExports(@CurrentUser() user: AuthContext): Promise<ExportListItem[]> {
    return this.reports.listExports(user);
  }

  @RequirePermission('reports:export')
  @Post('exports')
  @ApiOkResponse({ description: 'Queued an export; the worker builds it and a signed URL appears when ready.' })
  @ApiBadRequestResponse({ description: 'validation-failed for a bad type, format, or params; unknown-report-type.' })
  @ApiServiceUnavailableResponse({ description: 'export-storage-unavailable when object storage is not configured.' })
  requestExport(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Body() body: RequestExportDto, @Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<{ id: string; status: string }> {
    return this.reports.requestExport(user, access, body.type, body.format, (body.params ?? {}) as Record<string, unknown>, requestMeta(request, response));
  }

  @RequirePermission('reports:export')
  @Get('exports/:exportId')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: ExportStatusResponse, description: 'The export\'s status; when READY, a signed GET URL valid for 15 minutes.' })
  @ApiNotFoundResponse({ description: 'not-found for another requester\'s export.' })
  exportStatus(@CurrentUser() user: AuthContext, @Param('exportId', uuidParam('exportId')) exportId: string): Promise<ExportStatusResponse> {
    return this.reports.exportStatus(user, exportId);
  }

  @RequirePermission('reports:export')
  @Get('schedules')
  @ApiOkResponse({ type: [ScheduleView], description: 'The caller\'s scheduled reports.' })
  listSchedules(@CurrentUser() user: AuthContext): Promise<ScheduleView[]> {
    return this.reports.listSchedules(user);
  }

  @RequirePermission('reports:export')
  @Post('schedules')
  @ApiOkResponse({ description: 'Scheduled a report to be generated and emailed on its interval.' })
  @ApiBadRequestResponse({ description: 'validation-failed for a bad type, format, params, or interval.' })
  createSchedule(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Body() body: CreateScheduleDto, @Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<{ id: string; nextRunAt: string }> {
    return this.reports.createSchedule(user, access, body.type, body.format, body.params ?? {}, body.intervalDays, requestMeta(request, response));
  }

  @RequirePermission('reports:export')
  @Delete('schedules/:scheduleId')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ description: 'Cancelled the schedule.' })
  @ApiNotFoundResponse({ description: 'not-found for another caller\'s schedule.' })
  deleteSchedule(@CurrentUser() user: AuthContext, @Param('scheduleId', uuidParam('scheduleId')) scheduleId: string, @Req() request: Request, @Res({ passthrough: true }) response: Response): Promise<void> {
    return this.reports.deleteSchedule(user, scheduleId, requestMeta(request, response));
  }

  @RequirePermission('attendance:read')
  @Get('today')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: TodayResponse, description: 'The role-based Today screen: the caller\'s punch state, due tasks, and leave, across their scope.' })
  today(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access): Promise<TodayView> {
    return this.reports.today(user, access);
  }
}

/** The report params from the read query, keeping only the report-known keys (the service validates them). */
function reportParams(query: ReportQueryDto): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const key of ['from', 'to', 'userId', 'siteId', 'year'] as const) {
    const value = (query as Record<string, unknown>)[key];
    if (value !== undefined) {
      params[key] = value;
    }
  }
  return params;
}