import { Body, Controller, Get, HttpCode, HttpStatus, Patch, Post, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser, requestMeta, type AuthContext } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { TenantLogoUploadDto, TenantLogoUploadResponse, TenantSettingsResponse, UpdateTenantSettingsDto } from './tenant-settings.dto.js';
import { TenantSettingsService } from './tenant-settings.service.js';

@ApiTags('admin')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('admin/tenant-settings')
export class TenantSettingsController {
  constructor(private readonly service: TenantSettingsService) {}

  @RequirePermission('settings:write')
  @Get()
  @ApiOkResponse({ type: TenantSettingsResponse })
  get(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access): Promise<TenantSettingsResponse> {
    return this.service.get(user, access);
  }

  @RequirePermission('settings:write')
  @Patch()
  @ApiOkResponse({ type: TenantSettingsResponse })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: UpdateTenantSettingsDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TenantSettingsResponse> {
    return this.service.update(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('settings:write')
  @Post('logo-upload')
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: TenantLogoUploadResponse, description: 'Presigned tenant-scoped logo upload, valid for five minutes.' })
  createLogoUpload(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: TenantLogoUploadDto,
  ): Promise<TenantLogoUploadResponse> {
    return this.service.createLogoUpload(user, access, body);
  }
}
