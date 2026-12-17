import { Body, Controller, Get, Header, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiAcceptedResponse, ApiCookieAuth, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { AllowMfaPending, type AuthContext, CurrentUser, Public, requestMeta } from './auth-context.js';
import {
  ConsentDto,
  LoginDto,
  LoginResponse,
  MfaCodeDto,
  MfaEnrollmentResponse,
  MfaVerifyDto,
  PasswordResetConfirmDto,
  PasswordResetRequestDto,
  RecoveryCodesResponse,
  SessionResponse,
} from './auth.dto.js';
import { FailClosedRateLimit } from '../rate-limit/app-throttler.guard.js';
import { AnyAuthenticated } from '../rbac/rbac.decorators.js';
import { AuthService } from './auth.service.js';
import { MfaService } from './mfa.service.js';
import { SESSION_COOKIE, SessionCookie } from './session-cookie.js';

@ApiTags('auth')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly cookie: SessionCookie,
  ) {}

  @Public()
  @FailClosedRateLimit()
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: LoginResponse, description: 'Sets the session cookie.' })
  async login(
    @Body() body: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LoginResponse> {
    const result = await this.auth.login(body, requestMeta(request, response));
    this.cookie.set(response, result.token, result.expiresAt);
    return { mfaRequired: result.mfaRequired };
  }

  @AnyAuthenticated()
  @AllowMfaPending()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Revokes the session and clears the cookie.' })
  async logout(
    @CurrentUser() user: AuthContext,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(user, requestMeta(request, response));
    this.cookie.clear(response);
  }

  @AnyAuthenticated()
  @Get('session')
  @ApiOkResponse({ type: SessionResponse })
  async session(@CurrentUser() user: AuthContext): Promise<SessionResponse> {
    return {
      userId: user.userId,
      tenantId: user.tenantId,
      sessionId: user.sessionId,
      hasAttendanceConsent: await this.auth.hasAttendanceConsent(user),
    };
  }

  @Public()
  @FailClosedRateLimit()
  @Post('password-reset/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ description: 'Always the same response, whether or not the account exists.' })
  async requestPasswordReset(
    @Body() body: PasswordResetRequestDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.requestPasswordReset(body, requestMeta(request, response));
  }

  @Public()
  @FailClosedRateLimit()
  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Sets the new password and revokes every session of the user.' })
  async confirmPasswordReset(
    @Body() body: PasswordResetConfirmDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.confirmPasswordReset(body, requestMeta(request, response));
  }

  @AnyAuthenticated()
  @Post('consent')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Records consentVersion and consentAt for the signed-in user.' })
  async recordConsent(
    @CurrentUser() user: AuthContext,
    @Body() body: ConsentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.recordConsent(user, body.consentVersion, requestMeta(request, response));
  }
}

@ApiTags('auth')
@ApiCookieAuth(SESSION_COOKIE)
@FailClosedRateLimit()
@AnyAuthenticated()
@Controller('auth/mfa')
export class MfaController {
  constructor(private readonly mfa: MfaService) {}

  @Post('enroll')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: MfaEnrollmentResponse })
  enroll(
    @CurrentUser() user: AuthContext,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MfaEnrollmentResponse> {
    return this.mfa.enroll(user, requestMeta(request, response));
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: RecoveryCodesResponse })
  async confirm(
    @CurrentUser() user: AuthContext,
    @Body() body: MfaCodeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RecoveryCodesResponse> {
    return { recoveryCodes: await this.mfa.confirm(user, body.code, requestMeta(request, response)) };
  }

  @AllowMfaPending()
  @Post('verify')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Marks the session as MFA-verified.' })
  async verify(
    @CurrentUser() user: AuthContext,
    @Body() body: MfaVerifyDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.mfa.verify(user, body, requestMeta(request, response));
  }
}
