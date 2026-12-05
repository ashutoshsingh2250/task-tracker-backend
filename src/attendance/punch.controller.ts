import { Body, Controller, Headers, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { isUUID } from 'class-validator';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { invalidField } from '../org/org-common.js';
import type { Access } from '../rbac/access.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { PunchDto, PunchResultResponse, SelfieUploadResponse } from './punch.dto.js';
import { type PunchResult, PunchService } from './punch.service.js';

export const IDEMPOTENCY_KEY_HEADER = 'idempotency-key';
export const REPLAYED_HEADER = 'Idempotent-Replayed';

@ApiTags('attendance')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('attendance')
export class PunchController {
  constructor(private readonly service: PunchService) {}

  @RequirePermission('attendance:write')
  @Post('punch')
  @HttpCode(HttpStatus.CREATED)
  @ApiHeader({ name: 'Idempotency-Key', required: false, description: 'A client-generated UUID. Required here or as idempotencyKey in the body.' })
  @ApiCreatedResponse({ type: PunchResultResponse, description: 'The punch was evaluated and saved; status REJECTED is saved too.' })
  @ApiOkResponse({ type: PunchResultResponse, description: 'An earlier punch was returned (Idempotent-Replayed: true).' })
  @ApiConflictResponse({ description: 'already-checked-in or not-checked-in. Nothing was saved.' })
  @ApiUnprocessableEntityResponse({ description: 'selfie-required. Nothing was saved.' })
  @ApiForbiddenResponse({ description: 'consent-required, or attendance:write does not cover you.' })
  @ApiServiceUnavailableResponse({ description: 'selfie-storage-unavailable, when a selfie cannot be checked.' })
  async punch(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: PunchDto,
    @Headers(IDEMPOTENCY_KEY_HEADER) headerKey: string | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PunchResultResponse> {
    const idempotencyKey = resolveIdempotencyKey(headerKey, body.idempotencyKey);
    const result: PunchResult = await this.service.punch(user, access, { ...body, idempotencyKey }, requestMeta(request, response));
    if (result.replayed) {
      response.status(HttpStatus.OK);
      response.setHeader(REPLAYED_HEADER, 'true');
    }
    return result as PunchResultResponse;
  }

  @RequirePermission('attendance:write')
  @Post('selfie-uploads')
  @HttpCode(HttpStatus.CREATED)
  @ApiCreatedResponse({ type: SelfieUploadResponse, description: 'A presigned upload URL for one selfie, valid for 5 minutes.' })
  @ApiServiceUnavailableResponse({ description: 'selfie-storage-unavailable, when storage is not configured.' })
  createSelfieUpload(@CurrentUser() user: AuthContext): Promise<SelfieUploadResponse> {
    return this.service.createSelfieUpload(user);
  }
}

function resolveIdempotencyKey(header: string | undefined, body: string | undefined): string {
  if (header !== undefined && !isUUID(header)) {
    throw invalidField('Idempotency-Key', 'Use a UUID.');
  }
  if (header && body && header.toLowerCase() !== body.toLowerCase()) {
    throw invalidField('idempotencyKey', 'Must match the Idempotency-Key header.');
  }
  const key = header ?? body;
  if (!key) {
    throw invalidField('idempotencyKey', 'Send an Idempotency-Key header or idempotencyKey, a UUID the client generates.');
  }
  return key.toLowerCase();
}
