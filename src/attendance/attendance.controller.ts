import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { PageQueryDto } from '../common/pagination.js';
import type { Access } from '../rbac/access.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { AttendancePolicyService } from './attendance-policy.service.js';
import {
  BulkShiftAssignmentDto,
  BulkShiftAssignmentResponse,
  CreateGeofenceDto,
  CreateHolidayDto,
  CreateShiftAssignmentDto,
  CreateShiftDto,
  GeofencePage,
  GeofenceResponse,
  HolidayPage,
  HolidayResponse,
  ListGeofencesQueryDto,
  ListHolidaysQueryDto,
  ListShiftAssignmentsQueryDto,
  MAX_ACTIVE_GEOFENCES_PER_SITE,
  ShiftAssignmentPage,
  ShiftAssignmentResponse,
  ShiftPage,
  ShiftResponse,
  SiteAttendancePolicyResponse,
  TenantAttendancePolicyResponse,
  UpdateAttendancePolicyDto,
  UpdateGeofenceDto,
  UpdateHolidayDto,
  UpdateShiftAssignmentDto,
  UpdateShiftDto,
} from './attendance.dto.js';
import { GeofencesService } from './geofences.service.js';
import { HolidaysService } from './holidays.service.js';
import { ShiftAssignmentsService } from './shift-assignments.service.js';
import { ShiftsService } from './shifts.service.js';

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('attendance-policy')
export class AttendancePolicyController {
  constructor(private readonly service: AttendancePolicyService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: TenantAttendancePolicyResponse })
  get(@CurrentUser() user: AuthContext): Promise<TenantAttendancePolicyResponse> {
    return this.service.getTenantPolicy(user);
  }

  @RequirePermission('settings:write')
  @Patch()
  @ApiOkResponse({ type: TenantAttendancePolicyResponse, description: 'Needs settings:write at tenant scope. null removes an override.' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: UpdateAttendancePolicyDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TenantAttendancePolicyResponse> {
    return this.service.updateTenantPolicy(user, access, body, requestMeta(request, response));
  }
}

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('sites/:siteId/attendance-policy')
export class SiteAttendancePolicyController {
  constructor(private readonly service: AttendancePolicyService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: SiteAttendancePolicyResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
  ): Promise<SiteAttendancePolicyResponse> {
    return this.service.getSitePolicy(user, access, siteId);
  }

  @RequirePermission('attendance:configure')
  @Patch()
  @ApiOkResponse({ type: SiteAttendancePolicyResponse, description: 'Needs attendance:configure covering the site. null removes an override.' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Body() body: UpdateAttendancePolicyDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SiteAttendancePolicyResponse> {
    return this.service.updateSitePolicy(user, access, siteId, body, requestMeta(request, response));
  }
}

const GEOFENCE_INACTIVE = 'The geofence is already deactivated (geofence-inactive).';

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('sites/:siteId/geofences')
export class GeofencesController {
  constructor(private readonly service: GeofencesService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: GeofencePage })
  list(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Query() query: ListGeofencesQueryDto,
  ): Promise<GeofencePage> {
    return this.service.list(user, access, siteId, query);
  }

  @RequirePermission('org:read')
  @Get(':geofenceId')
  @ApiOkResponse({ type: GeofenceResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Param('geofenceId', uuidParam('geofenceId')) geofenceId: string,
  ): Promise<GeofenceResponse> {
    return this.service.get(user, access, siteId, geofenceId);
  }

  @RequirePermission('geofences:write')
  @Post()
  @ApiCreatedResponse({ type: GeofenceResponse, description: 'Needs geofences:write covering the site.' })
  @ApiConflictResponse({ description: `The site has ${MAX_ACTIVE_GEOFENCES_PER_SITE} active geofences (geofence-limit-reached).` })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Body() body: CreateGeofenceDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GeofenceResponse> {
    return this.service.create(user, access, siteId, body, requestMeta(request, response));
  }

  @RequirePermission('geofences:write')
  @Patch(':geofenceId')
  @ApiOkResponse({ type: GeofenceResponse })
  @ApiConflictResponse({ description: GEOFENCE_INACTIVE })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Param('geofenceId', uuidParam('geofenceId')) geofenceId: string,
    @Body() body: UpdateGeofenceDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<GeofenceResponse> {
    return this.service.update(user, access, siteId, geofenceId, body, requestMeta(request, response));
  }

  @RequirePermission('geofences:write')
  @Delete(':geofenceId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the geofence. It is kept, because punches refer to it.' })
  @ApiConflictResponse({
    description: `The site's last active geofence while its outside-fence policy is BLOCK (last-geofence-required). ${GEOFENCE_INACTIVE}`,
  })
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) siteId: string,
    @Param('geofenceId', uuidParam('geofenceId')) geofenceId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, siteId, geofenceId, requestMeta(request, response));
  }
}

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('shifts')
export class ShiftsController {
  constructor(private readonly service: ShiftsService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: ShiftPage })
  list(@CurrentUser() user: AuthContext, @Query() query: PageQueryDto): Promise<ShiftPage> {
    return this.service.list(user, query);
  }

  @RequirePermission('org:read')
  @Get(':shiftId')
  @ApiOkResponse({ type: ShiftResponse })
  get(@CurrentUser() user: AuthContext, @Param('shiftId', uuidParam('shiftId')) id: string): Promise<ShiftResponse> {
    return this.service.get(user, id);
  }

  @RequirePermission('attendance:configure')
  @Post()
  @ApiCreatedResponse({ type: ShiftResponse, description: 'Needs attendance:configure at tenant scope.' })
  @ApiConflictResponse({ description: 'A live shift has this name (shift-name-taken).' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateShiftDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ShiftResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Patch(':shiftId')
  @ApiOkResponse({ type: ShiftResponse, description: 'Needs attendance:configure at tenant scope.' })
  @ApiConflictResponse({ description: 'A live shift has this name (shift-name-taken).' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('shiftId', uuidParam('shiftId')) id: string,
    @Body() body: UpdateShiftDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ShiftResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Delete(':shiftId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the shift. Needs attendance:configure at tenant scope.' })
  @ApiConflictResponse({ description: 'Current or future assignments use the shift (shift-in-use).' })
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('shiftId', uuidParam('shiftId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, id, requestMeta(request, response));
  }
}

const OVERLAP = { description: 'The dates overlap another assignment of the same person (shift-assignment-overlap); conflicts lists them.' };

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('shift-assignments')
export class ShiftAssignmentsController {
  constructor(private readonly service: ShiftAssignmentsService) {}

  @RequirePermission('attendance:read')
  @Get()
  @ApiOkResponse({ type: ShiftAssignmentPage, description: 'Assignments of the people the caller reaches with attendance:read.' })
  list(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Query() query: ListShiftAssignmentsQueryDto,
  ): Promise<ShiftAssignmentPage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('attendance:configure')
  @Post()
  @ApiCreatedResponse({ type: ShiftAssignmentResponse, description: 'Needs attendance:configure reaching the user.' })
  @ApiConflictResponse(OVERLAP)
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateShiftAssignmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ShiftAssignmentResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Post('bulk')
  @ApiCreatedResponse({ type: BulkShiftAssignmentResponse, description: 'All users are assigned, or none. Needs attendance:configure reaching every user.' })
  @ApiForbiddenResponse({ description: 'Some users are outside the caller’s scope (out-of-scope); userIds lists them.' })
  @ApiConflictResponse(OVERLAP)
  async bulk(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: BulkShiftAssignmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BulkShiftAssignmentResponse> {
    const assignments = await this.service.bulk(user, access, body, requestMeta(request, response));
    return { createdCount: assignments.length, assignments };
  }

  @RequirePermission('attendance:configure')
  @Patch(':assignmentId')
  @ApiOkResponse({ type: ShiftAssignmentResponse, description: 'Dates before today cannot change.' })
  @ApiConflictResponse(OVERLAP)
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('assignmentId', uuidParam('assignmentId')) id: string,
    @Body() body: UpdateShiftAssignmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ShiftAssignmentResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Delete(':assignmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Removes an assignment that has not started.' })
  @ApiConflictResponse({ description: 'The assignment has started (shift-assignment-started); end it with effectiveTo instead.' })
  async remove(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('assignmentId', uuidParam('assignmentId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.remove(user, access, id, requestMeta(request, response));
  }
}

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('holidays')
export class HolidaysController {
  constructor(private readonly service: HolidaysService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: HolidayPage, description: 'Tenant-wide holidays and those of the sites the caller can see, by date.' })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: ListHolidaysQueryDto): Promise<HolidayPage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('org:read')
  @Get(':holidayId')
  @ApiOkResponse({ type: HolidayResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('holidayId', uuidParam('holidayId')) id: string,
  ): Promise<HolidayResponse> {
    return this.service.get(user, access, id);
  }

  @RequirePermission('attendance:configure')
  @Post()
  @ApiCreatedResponse({
    type: HolidayResponse,
    description: 'A tenant-wide holiday needs attendance:configure at tenant scope; a site holiday, covering the site.',
  })
  @ApiConflictResponse({ description: 'A holiday exists for this scope and date (holiday-exists).' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateHolidayDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<HolidayResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Patch(':holidayId')
  @ApiOkResponse({ type: HolidayResponse })
  @ApiConflictResponse({ description: 'A holiday exists for this scope and date (holiday-exists).' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('holidayId', uuidParam('holidayId')) id: string,
    @Body() body: UpdateHolidayDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<HolidayResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:configure')
  @Delete(':holidayId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deletes the holiday.' })
  async remove(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('holidayId', uuidParam('holidayId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.remove(user, access, id, requestMeta(request, response));
  }
}
