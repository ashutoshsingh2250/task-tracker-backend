import { Body, Controller, Delete, Get, Header, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Put, Query } from '@nestjs/common';
import { ApiCookieAuth, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsObject, IsOptional, IsString, IsUrl, MaxLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { type AuthContext, CurrentUser } from '../auth/auth-context.js';
import { AnyAuthenticated, RequirePermission } from '../rbac/rbac.decorators.js';
import { NotificationsService } from './notifications.service.js';

export class NotificationQueryDto {
  @IsOptional()
  @IsString()
  cursor?: string;
}

export class NotificationPreferencesDto {
  @IsOptional()
  @IsBoolean()
  email?: boolean;

  @IsOptional()
  @IsBoolean()
  push?: boolean;
}

class PushKeysDto {
  @IsString()
  @MaxLength(256)
  p256dh!: string;

  @IsString()
  @MaxLength(256)
  auth!: string;
}

export class PushSubscriptionDto {
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(2048)
  endpoint!: string;

  @IsObject()
  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  userAgent?: string;
}

export class DeletePushSubscriptionDto {
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(2048)
  endpoint!: string;
}

@ApiTags('notifications')
@ApiCookieAuth('session')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @AnyAuthenticated()
  @Get()
  @Header('Cache-Control', 'no-store')
  list(@CurrentUser() user: AuthContext, @Query() query: NotificationQueryDto) {
    return this.notifications.list(user, query.cursor);
  }

  @AnyAuthenticated()
  @Patch(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  async markRead(@CurrentUser() user: AuthContext, @Param('id', new ParseUUIDPipe()) id: string): Promise<void> {
    await this.notifications.markRead(user, id);
  }

  @AnyAuthenticated()
  @Get('preferences')
  getPreferences(@CurrentUser() user: AuthContext) {
    return this.notifications.getPreferences(user);
  }

  @AnyAuthenticated()
  @Patch('preferences')
  updatePreferences(@CurrentUser() user: AuthContext, @Body() body: NotificationPreferencesDto) {
    const input: { email?: boolean; push?: boolean } = {};
    if (typeof body.email === 'boolean') input.email = body.email;
    if (typeof body.push === 'boolean') input.push = body.push;
    return this.notifications.updatePreferences(user, input);
  }

  @AnyAuthenticated()
  @Get('push/config')
  pushConfig() {
    return this.notifications.pushConfig();
  }

  @AnyAuthenticated()
  @Put('push-subscriptions')
  @HttpCode(HttpStatus.NO_CONTENT)
  async registerPush(@CurrentUser() user: AuthContext, @Body() body: PushSubscriptionDto): Promise<void> {
    await this.notifications.upsertPushSubscription(user, body);
  }

  @AnyAuthenticated()
  @Delete('push-subscriptions')
  @HttpCode(HttpStatus.NO_CONTENT)
  async removePush(@CurrentUser() user: AuthContext, @Body() body: DeletePushSubscriptionDto): Promise<void> {
    await this.notifications.removePushSubscription(user, body.endpoint);
  }

  @RequirePermission('settings:write')
  @Get('admin/failures')
  @Header('Cache-Control', 'no-store')
  failures(@CurrentUser() user: AuthContext) {
    return this.notifications.failures(user);
  }
}
