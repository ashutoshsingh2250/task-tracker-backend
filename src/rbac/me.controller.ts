import { Controller, Get, Header } from '@nestjs/common';
import { ApiCookieAuth, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { type AuthContext, CurrentUser } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { AccessService } from './access.service.js';
import { MeResponse } from './rbac.dto.js';
import { AnyAuthenticated } from './rbac.decorators.js';

@ApiTags('auth')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('auth')
export class MeController {
  constructor(private readonly access: AccessService) {}

  @AnyAuthenticated()
  @Get('me')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: MeResponse, description: 'For UI hints only. The server checks permission and scope on every request.' })
  me(@CurrentUser() user: AuthContext): Promise<MeResponse> {
    return this.access.me(user);
  }
}
