import { Body, Controller, Get, Header, HttpCode, HttpStatus, Param, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import {
  DayMapQueryDto,
  DayMapResponse,
  FlaggedPunchPage,
  LiveBoardPage,
  MAX_REGISTER_DAYS,
  MyScheduleResponse,
  PlacementQueryDto,
  PunchReviewResultResponse,
  RegisterPage,
  RegisterQueryDto,
  ReviewPunchDto,
  SelfieViewResponse,
} from './attendance-views.dto.js';
import { AttendanceViewsService, VIEW_LIMITS, VIEW_WINDOW_MINUTES } from './attendance-views.service.js';
import { PunchReviewService } from './punch-review.service.js';

/** Manager and admin attendance views and flagged-punch review (PROJECT_SPEC.md Section 8.3.5). */
@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('attendance')
export class AttendanceViewsController {
  constructor(
    private readonly views: AttendanceViewsService,
    private readonly reviews: PunchReviewService,
  ) {}

  @RequirePermission('attendance:read')
  @Get('live-board')
  @ApiOkResponse({
    type: LiveBoardPage,
    description: "People in your scope whose last counted punch toward today (the punch site's timezone) is a check-in. No position or selfie.",
  })
  liveBoard(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PlacementQueryDto): Promise<LiveBoardPage> {
    return this.views.liveBoard(user, access, query);
  }

  @RequirePermission('attendance:read')
  @Get('register')
  @ApiOkResponse({ type: RegisterPage, description: 'Stored attendance days of the people in your scope (yourself only, for an employee). No punches, position, or selfie.' })
  @ApiBadRequestResponse({ description: `The range is reversed or covers more than ${MAX_REGISTER_DAYS} days.` })
  @ApiForbiddenResponse({ description: 'out-of-scope when userId is outside your attendance:read scope.' })
  register(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: RegisterQueryDto): Promise<RegisterPage> {
    return this.views.register(user, access, query);
  }

  @RequirePermission('attendance:read')
  @Get('me/schedule')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: MyScheduleResponse, description: "The signed-in user's shift and attendance timeline for today's site-local work date. Punches include no location or device data." })
  mySchedule(@CurrentUser() user: AuthContext): Promise<MyScheduleResponse> {
    return this.views.mySchedule(user);
  }

  @RequirePermission('attendance:approve')
  @Get('flagged-punches')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: FlaggedPunchPage, description: 'Flagged punches without a review, of the people you approve for, your own excluded.' })
  flaggedPunches(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PlacementQueryDto): Promise<FlaggedPunchPage> {
    return this.views.flaggedQueue(user, access, query);
  }

  @RequirePermission('attendance:approve')
  @Post('punches/:punchId/review')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: PunchReviewResultResponse, description: 'Reviewed. A rejected punch stops counting, and its day is recomputed (finalized again if it was final).' })
  @ApiForbiddenResponse({ description: 'self-review-forbidden for your own punch, at any scope; out-of-scope when attendance:approve does not cover its owner.' })
  @ApiNotFoundResponse({ description: 'No such punch.' })
  @ApiConflictResponse({ description: 'punch-not-reviewable (not FLAGGED), or punch-already-reviewed (including a concurrent review that won).' })
  review(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('punchId', uuidParam('punchId')) punchId: string,
    @Body() body: ReviewPunchDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PunchReviewResultResponse> {
    return this.reviews.review(user, access, punchId, body, requestMeta(request, response));
  }

  @RequirePermission('attendance:read')
  @Get('punches/:punchId/selfie')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: SelfieViewResponse, description: 'A link to the selfie, valid for 60 seconds. Every view is audited.' })
  @ApiForbiddenResponse({ description: "out-of-scope: only the person and approvers whose attendance:approve covers them can view it." })
  @ApiNotFoundResponse({ description: 'No such punch, or it has no selfie.' })
  @ApiTooManyRequestsResponse({ description: `view-limit-reached: ${VIEW_LIMITS.SELFIE} selfie views in ${VIEW_WINDOW_MINUTES} minutes, with Retry-After.` })
  @ApiServiceUnavailableResponse({ description: 'selfie-storage-unavailable.' })
  selfie(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('punchId', uuidParam('punchId')) punchId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SelfieViewResponse> {
    return this.views.selfie(user, access, punchId, requestMeta(request, response));
  }

  @RequirePermission('attendance:approve')
  @Get('day-map')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: DayMapResponse, description: "One person's punches on one date with positions, and the site's geofences. Audited when it is not your own." })
  @ApiForbiddenResponse({ description: 'out-of-scope when attendance:approve does not cover the person.' })
  @ApiTooManyRequestsResponse({ description: `view-limit-reached: ${VIEW_LIMITS.MAP} map views in ${VIEW_WINDOW_MINUTES} minutes, with Retry-After.` })
  dayMap(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Query() query: DayMapQueryDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DayMapResponse> {
    return this.views.dayMap(user, access, query, requestMeta(request, response));
  }
}
