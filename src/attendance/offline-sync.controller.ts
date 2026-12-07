import { Body, Controller, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { OfflineSyncDto, OfflineSyncResponse } from './offline-sync.dto.js';
import { OfflineSyncService } from './offline-sync.service.js';

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('attendance')
export class OfflineSyncController {
  constructor(private readonly service: OfflineSyncService) {}

  @RequirePermission('attendance:write')
  @Post('punches/sync')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: OfflineSyncResponse,
    description:
      'The queued punches, synced oldest first. Each result is a punch, a replay, or the Problem Details of a refusal (one bad item does not block the rest).',
  })
  sync(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: OfflineSyncDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OfflineSyncResponse> {
    return this.service.sync(user, access, body, requestMeta(request, response));
  }
}