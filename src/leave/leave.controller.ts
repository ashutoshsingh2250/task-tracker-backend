import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import { ApiBadRequestResponse, ApiConflictResponse, ApiCookieAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNotFoundResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { PageQueryDto } from '../common/pagination.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import {
  AdjustBalanceDto,
  BalancePage,
  BalanceResponse,
  CreateLeaveRequestDto,
  CreateLeaveTypeDto,
  LeaveCalendarQueryDto,
  LeaveDecisionDto,
  LeaveDecisionResponse,
  LeaveRequestPage,
  LeaveRequestResponse,
  LeaveTypeListQueryDto,
  LeaveTypeResponse,
  MyLeaveRequestsQueryDto,
  PendingLeaveRequestPage,
  TeamCalendarResponse,
  UpdateLeaveTypeDto,
} from './leave.dto.js';
import { LeaveBalanceService } from './leave-balance.service.js';
import { LeaveCalendarService } from './leave-calendar.service.js';
import { LeaveRequestsService } from './leave-requests.service.js';
import { LeaveTypesService } from './leave-types.service.js';

const TYPES_FORBIDDEN = 'out-of-scope: changing leave types needs settings:write at tenant scope.';
const DECIDE_FORBIDDEN = 'self-approval-forbidden for your own request, out-of-scope when leave:approve does not reach the requester, or leave-wrong-stage when the HR stage is waiting for HR.';
const DECIDE_CONFLICT = 'leave-request-closed when it was already decided, or leave-overlap, leave-holiday-conflict, or leave-balance-insufficient on an approval that no longer holds.';

/** The tenant's leave types (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). */
@ApiTags('leave')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('leave/types')
export class LeaveTypesController {
  constructor(private readonly service: LeaveTypesService) {}

  @RequirePermission('leave:read')
  @Get()
  @ApiOkResponse({ type: [LeaveTypeResponse], description: 'Active types in name order; deactivated ones after them when asked.' })
  list(@CurrentUser() user: AuthContext, @Query() query: LeaveTypeListQueryDto): Promise<LeaveTypeResponse[]> {
    return this.service.list(user, query.includeInactive === 'true');
  }

  @RequirePermission('settings:write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: LeaveTypeResponse })
  @ApiBadRequestResponse({ description: 'validation-failed, including a bad accrual or day count.' })
  @ApiForbiddenResponse({ description: TYPES_FORBIDDEN })
  @ApiConflictResponse({ description: 'leave-type-name-taken or leave-type-code-taken.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateLeaveTypeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveTypeResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('settings:write')
  @Patch(':typeId')
  @ApiOkResponse({ type: LeaveTypeResponse })
  @ApiBadRequestResponse({ description: 'validation-failed, including nothing to change.' })
  @ApiForbiddenResponse({ description: TYPES_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such type in your tenant.' })
  @ApiConflictResponse({ description: 'leave-type-code-taken, or leave-type-inactive when it is already deactivated.' })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('typeId', uuidParam('typeId')) typeId: string,
    @Body() body: UpdateLeaveTypeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveTypeResponse> {
    return this.service.update(user, access, typeId, body, requestMeta(request, response));
  }

  @RequirePermission('settings:write')
  @Delete(':typeId')
  @ApiOkResponse({ type: LeaveTypeResponse, description: 'Deactivated. Types are changed, never deleted.' })
  @ApiForbiddenResponse({ description: TYPES_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such type in your tenant.' })
  @ApiConflictResponse({ description: 'leave-type-in-use, with requestCount, or leave-type-required when it is the last active type.' })
  deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('typeId', uuidParam('typeId')) typeId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveTypeResponse> {
    return this.service.deactivate(user, access, typeId, requestMeta(request, response));
  }
}

/** Leave requests and the manager-to-HR approval chain (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). */
@ApiTags('leave')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('leave/requests')
export class LeaveRequestsController {
  constructor(private readonly service: LeaveRequestsService) {}

  @RequirePermission('leave:read')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: LeaveRequestResponse, description: 'PENDING at the MANAGER stage.' })
  @ApiBadRequestResponse({ description: 'validation-failed, leave-range-invalid, or leave-date-invalid for a start before today or outside your active period.' })
  @ApiConflictResponse({ description: 'leave-type-inactive, leave-open-overlap, or leave-balance-insufficient, with the available days.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateLeaveRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveRequestResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('leave:read')
  @Get('mine')
  @ApiOkResponse({ type: LeaveRequestPage, description: 'Your own requests, newest first.' })
  listMine(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: MyLeaveRequestsQueryDto): Promise<LeaveRequestPage> {
    return this.service.listMine(user, access, query);
  }

  @RequirePermission('leave:approve')
  @Get('pending')
  @ApiOkResponse({ type: PendingLeaveRequestPage, description: 'PENDING requests of the people your leave:approve reaches, your own excluded, oldest first.' })
  listPending(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PageQueryDto): Promise<PendingLeaveRequestPage> {
    return this.service.listPending(user, access, query);
  }

  @RequirePermission('leave:read')
  @Get(':requestId')
  @ApiOkResponse({ type: LeaveRequestResponse })
  @ApiForbiddenResponse({ description: "out-of-scope: someone else's request needs leave:approve reaching the requester." })
  @ApiNotFoundResponse({ description: 'No such request in your tenant.' })
  get(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Param('requestId', uuidParam('requestId')) requestId: string): Promise<LeaveRequestResponse> {
    return this.service.get(user, access, requestId);
  }

  @RequirePermission('leave:read')
  @Post(':requestId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: LeaveDecisionResponse })
  @ApiNotFoundResponse({ description: 'Not one of your requests.' })
  @ApiConflictResponse({ description: 'leave-request-closed: only a PENDING request can be cancelled.' })
  cancel(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Body() body: LeaveDecisionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveDecisionResponse> {
    return this.service.cancel(user, access, requestId, body, requestMeta(request, response));
  }

  @RequirePermission('leave:approve')
  @Post(':requestId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: LeaveDecisionResponse, description: 'At the manager stage of a type that needs HR, this advances the request to the HR stage; otherwise it is APPROVED, the balance is reserved, and the covered attendance days recompute.' })
  @ApiForbiddenResponse({ description: DECIDE_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such request in your tenant.' })
  @ApiConflictResponse({ description: DECIDE_CONFLICT })
  approve(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Body() body: LeaveDecisionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveDecisionResponse> {
    return this.service.approve(user, access, requestId, body, requestMeta(request, response));
  }

  @RequirePermission('leave:approve')
  @Post(':requestId/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: LeaveDecisionResponse, description: 'REJECTED; the covered attendance days recompute.' })
  @ApiForbiddenResponse({ description: DECIDE_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such request in your tenant.' })
  @ApiConflictResponse({ description: DECIDE_CONFLICT })
  reject(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Body() body: LeaveDecisionDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LeaveDecisionResponse> {
    return this.service.reject(user, access, requestId, body, requestMeta(request, response));
  }
}

/** Leave balances (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). */
@ApiTags('leave')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('leave/balances')
export class LeaveBalancesController {
  constructor(private readonly service: LeaveBalanceService) {}

  @RequirePermission('leave:read')
  @Get('mine')
  @ApiOkResponse({ type: BalancePage, description: 'Your own balances, newest year first.' })
  listMine(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PageQueryDto): Promise<BalancePage> {
    return this.service.listMine(user, access, query);
  }

  @RequirePermission('leave:read')
  @Get(':userId')
  @ApiOkResponse({ type: BalancePage, description: "The user's balances, when leave:read reaches them." })
  @ApiForbiddenResponse({ description: 'out-of-scope: leave:read does not reach the user.' })
  @ApiNotFoundResponse({ description: 'No such user in your tenant.' })
  listFor(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Param('userId', uuidParam('userId')) userId: string, @Query() query: PageQueryDto): Promise<BalancePage> {
    return this.service.listFor(user, access, query, userId);
  }

  @RequirePermission('leave:approve')
  @Post(':userId/adjust')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: BalanceResponse, description: 'The balance after the manual adjustment, audited in the same transaction. The note is kept out of the audit log.' })
  @ApiBadRequestResponse({ description: 'validation-failed, including a bad year or days.' })
  @ApiForbiddenResponse({ description: 'out-of-scope: adjusting a balance needs leave:approve at tenant scope and leave:read reaching the user.' })
  @ApiNotFoundResponse({ description: 'No such user or type in your tenant.' })
  adjust(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: AdjustBalanceDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<BalanceResponse> {
    return this.service.adjustFor(user, access, userId, body.leaveTypeId, body.year, body, requestMeta(request, response));
  }
}

/** The team leave calendar (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). */
@ApiTags('leave')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('leave/calendar')
export class LeaveCalendarController {
  constructor(private readonly service: LeaveCalendarService) {}

  @RequirePermission('leave:read')
  @Get()
  @ApiOkResponse({ type: TeamCalendarResponse, description: 'Approved leave dates and half days of everyone leave:read reaches, in a window centered on today. No types, no reasons.' })
  team(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: LeaveCalendarQueryDto): Promise<TeamCalendarResponse> {
    return this.service.team(user, access, query);
  }
}
