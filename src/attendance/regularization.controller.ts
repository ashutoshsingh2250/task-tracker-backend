import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { PageQueryDto } from '../common/pagination.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import {
  ApproveRegularizationDto,
  CreateRegularizationDto,
  MyRegularizationsQueryDto,
  PendingRegularizationPage,
  RegularizationDecisionResponse,
  RegularizationPage,
  RegularizationResponse,
  RejectRegularizationDto,
} from './regularization.dto.js';
import { RegularizationService } from './regularization.service.js';

const DECIDE_CONFLICT = 'regularization-request-closed: it was already approved, rejected, or cancelled.';
const DECIDE_FORBIDDEN = 'self-approval-forbidden for your own request, or out-of-scope when attendance:approve does not cover the requester.';

/** Corrections to attendance (PROJECT_SPEC.md Section 8.3.4). */
@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('attendance/regularization-requests')
export class RegularizationController {
  constructor(private readonly service: RegularizationService) {}

  @RequirePermission('attendance:write')
  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: RegularizationResponse, description: 'The request is PENDING, and the day shows REGULARIZATION_PENDING until it is decided.' })
  @ApiUnprocessableEntityResponse({
    description:
      'regularization-date-in-future, regularization-window-closed, no-shift-assignment, not-active-on-date, regularization-times-invalid, or correction-type-mismatch.',
  })
  @ApiConflictResponse({ description: 'regularization-request-open for the date, or too-many-open-requests.' })
  @ApiTooManyRequestsResponse({ description: 'regularization-daily-limit: 5 requests already made today (site timezone), with Retry-After.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateRegularizationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RegularizationResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:write')
  @Get('mine')
  @ApiOkResponse({ type: RegularizationPage, description: 'Your own requests, newest first.' })
  listMine(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: MyRegularizationsQueryDto): Promise<RegularizationPage> {
    return this.service.listMine(user, access, query);
  }

  @RequirePermission('attendance:write')
  @Post(':requestId/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: RegularizationDecisionResponse, description: 'Cancelled, with the day as recomputed in the same transaction.' })
  @ApiNotFoundResponse({ description: 'Not one of your requests.' })
  @ApiConflictResponse({ description: 'regularization-request-closed: only a PENDING request can be cancelled.' })
  cancel(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RegularizationDecisionResponse> {
    return this.service.cancel(user, access, requestId, requestMeta(request, response));
  }

  @RequirePermission('attendance:approve')
  @Get('pending')
  @ApiOkResponse({ type: PendingRegularizationPage, description: 'PENDING requests of the people in your scope, your own excluded, oldest first.' })
  listPending(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PageQueryDto): Promise<PendingRegularizationPage> {
    return this.service.listPending(user, access, query);
  }

  @RequirePermission('attendance:approve')
  @Post(':requestId/approve')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: RegularizationDecisionResponse, description: 'Approved: the IN and OUT punches are created and the day is recomputed.' })
  @ApiForbiddenResponse({ description: DECIDE_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such request.' })
  @ApiConflictResponse({
    description: `${DECIDE_CONFLICT} Or requester-not-eligible: the requester is no longer active on the date or has no shift on it (reason); reject instead.`,
  })
  approve(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Body() body: ApproveRegularizationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RegularizationDecisionResponse> {
    return this.service.approve(user, access, requestId, body.comment, requestMeta(request, response));
  }

  @RequirePermission('attendance:approve')
  @Post(':requestId/reject')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: RegularizationDecisionResponse, description: 'Rejected, with the day as recomputed in the same transaction.' })
  @ApiForbiddenResponse({ description: DECIDE_FORBIDDEN })
  @ApiNotFoundResponse({ description: 'No such request.' })
  @ApiConflictResponse({ description: DECIDE_CONFLICT })
  reject(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('requestId', uuidParam('requestId')) requestId: string,
    @Body() body: RejectRegularizationDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RegularizationDecisionResponse> {
    return this.service.reject(user, access, requestId, body.comment, requestMeta(request, response));
  }
}
