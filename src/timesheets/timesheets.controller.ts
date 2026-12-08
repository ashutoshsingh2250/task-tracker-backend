import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBadRequestResponse, ApiConflictResponse, ApiCookieAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { PageQueryDto } from '../common/pagination.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import {
  CreateTimeEntryDto,
  PendingPageResponse,
  TimeEntryResponse,
  TimesheetSettingsResponse,
  type TimeEntryView,
  UpdateTimeEntryDto,
  UpdateTimesheetSettingsDto,
  UtilizationQueryDto,
  UtilizationResponse,
  type UtilizationView,
  WeekDecisionDto,
  WeekDecisionResponse,
  type WeekDecisionResult,
  WeekQueryDto,
  WeekResponse,
  type WeekView,
  WeekSubmitQueryDto,
  WeekSubmitResponse,
  type PendingPage,
} from './timesheets.dto.js';
import { type SubmitResult, TimesheetsService } from './timesheets.service.js';

const OWN_ENTRY_FORBIDDEN = 'out-of-scope when someone else owns the entry, or timesheet-self-approval-forbidden when you decide your own week.';

/** The owner's daily time entries (PROJECT_SPEC.md Section 8.6; docs/DECISIONS.md, "Timesheets"). */
@ApiTags('timesheets')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('time-entries')
export class TimeEntriesController {
  constructor(private readonly service: TimesheetsService) {}

  @RequirePermission('timesheets:read')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: TimeEntryResponse, description: 'The caller\'s new entry, DRAFT.' })
  @ApiBadRequestResponse({ description: 'timesheet-date-invalid for a day after today, or timesheet-task-invalid for an unknown or archived task.' })
  @ApiConflictResponse({ description: 'timesheet-day-entry-exists: the day already has an entry; edit it instead.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateTimeEntryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TimeEntryView> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('timesheets:read')
  @Patch(':entryId')
  @ApiOkResponse({ type: TimeEntryResponse, description: 'The owner\'s still-open entry after the edit.' })
  @ApiBadRequestResponse({ description: 'timesheet-task-invalid for an unknown or archived task.' })
  @ApiForbiddenResponse({ description: 'timesheet-not-own: the entry is not the caller\'s.' })
  @ApiNotFoundResponse({ description: 'No such entry in your tenant.' })
  @ApiConflictResponse({ description: 'timesheet-entry-locked when it is already SUBMITTED or APPROVED.' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('entryId', uuidParam('entryId')) entryId: string,
    @Body() body: UpdateTimeEntryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TimeEntryView> {
    return this.service.update(user, access, entryId, body, requestMeta(request, response));
  }

  @RequirePermission('timesheets:read')
  @Delete(':entryId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'The owner\'s still-open entry is removed.' })
  @ApiForbiddenResponse({ description: 'timesheet-not-own: the entry is not the caller\'s.' })
  @ApiNotFoundResponse({ description: 'No such entry in your tenant.' })
  @ApiConflictResponse({ description: 'timesheet-entry-locked when it is already SUBMITTED or APPROVED.' })
  delete(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('entryId', uuidParam('entryId')) entryId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    return this.service.delete(user, access, entryId, requestMeta(request, response));
  }
}

/** The owner's week and its submission (PROJECT_SPEC.md Section 8.6; docs/DECISIONS.md, "Timesheets"). */
@ApiTags('timesheets')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('timesheets')
export class TimesheetsWeekController {
  constructor(private readonly service: TimesheetsService) {}

  @RequirePermission('timesheets:read')
  @Get('week')
  @ApiOkResponse({ type: WeekResponse, description: 'The caller\'s week, with per-day overrun warnings against the tenant tolerance.' })
  week(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: WeekQueryDto): Promise<WeekView> {
    return this.service.week(user, access, query);
  }

  @RequirePermission('timesheets:read')
  @Post('submit')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: WeekSubmitResponse, description: 'The week\'s open entries move to SUBMITTED.' })
  @ApiConflictResponse({ description: 'timesheet-week-empty: the week has no draft or rejected entry to submit.' })
  submit(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Query() query: WeekSubmitQueryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SubmitResult> {
    return this.service.submit(user, access, query, requestMeta(request, response));
  }

  @RequirePermission('timesheets:read')
  @Get('settings')
  @ApiOkResponse({ type: TimesheetSettingsResponse, description: 'The tenant\'s effective timesheets settings.' })
  settings(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access): Promise<TimesheetSettingsResponse> {
    return this.service.settings(user, access);
  }

  @RequirePermission('settings:write')
  @Patch('settings')
  @ApiOkResponse({ type: TimesheetSettingsResponse, description: 'The settings after the change. Needs settings:write at tenant scope; nothing to change is 400.' })
  @ApiForbiddenResponse({ description: 'out-of-scope: changing timesheet settings needs settings:write at tenant scope.' })
  updateSettings(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: UpdateTimesheetSettingsDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TimesheetSettingsResponse> {
    return this.service.updateSettings(user, access, body, requestMeta(request, response));
  }
}

/** Approvals and the utilization report (PROJECT_SPEC.md Section 8.6; docs/DECISIONS.md, "Timesheets"). */
@ApiTags('timesheets')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('timesheets')
export class TimesheetsApprovalsController {
  constructor(private readonly service: TimesheetsService) {}

  @RequirePermission('timesheets:approve')
  @Get('pending')
  @ApiOkResponse({ type: PendingPageResponse, description: 'SUBMITTED entries of the people your timesheets:approve reaches, your own excluded, oldest first.' })
  pending(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PageQueryDto): Promise<PendingPage> {
    return this.service.pending(user, access, query);
  }

  @RequirePermission('timesheets:read')
  @Get('utilization')
  @ApiOkResponse({ type: UtilizationResponse, description: 'Approved minutes per user and task, for the people timesheets:read reaches, in a date window.' })
  @ApiBadRequestResponse({ description: 'validation-failed when from is after to.' })
  utilization(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: UtilizationQueryDto): Promise<UtilizationView> {
    return this.service.utilization(user, access, query);
  }

  @RequirePermission('timesheets:approve')
  @Post(':userId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: WeekDecisionResponse, description: 'The user\'s SUBMITTED week moves to APPROVED and counts for utilization.' })
  @ApiForbiddenResponse({ description: OWN_ENTRY_FORBIDDEN })
  @ApiConflictResponse({ description: 'timesheet-entry-not-submitted when the week is not SUBMITTED, or a concurrent decision already moved it.' })
  approve(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: WeekDecisionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WeekDecisionResult> {
    return this.service.approve(user, access, userId, body, requestMeta(request, response));
  }

  @RequirePermission('timesheets:approve')
  @Post(':userId/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: WeekDecisionResponse, description: 'The user\'s SUBMITTED week is sent back to REJECTED for edits and resubmission.' })
  @ApiForbiddenResponse({ description: OWN_ENTRY_FORBIDDEN })
  @ApiConflictResponse({ description: 'timesheet-entry-not-submitted when the week is not SUBMITTED, or a concurrent decision already moved it.' })
  reject(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: WeekDecisionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WeekDecisionResult> {
    return this.service.reject(user, access, userId, body, requestMeta(request, response));
  }
}
