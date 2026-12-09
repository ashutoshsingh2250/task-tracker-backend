import { Controller, Get, Header, Param, ParseUUIDPipe, Post, Query, Body, Req, Res } from '@nestjs/common';
import { ApiCookieAuth, ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { RequirePermission, CurrentAccess } from '../rbac/rbac.decorators.js';
import type { Access } from '../rbac/access.js';
import { AuditQueryDto, CreateAuditExportDto } from './audit.dto.js';
import type { AuditFilters } from './audit-read.repository.js';
import { AuditService } from './audit.service.js';

@ApiTags('audit')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('audit-logs')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @RequirePermission('audit:read')
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'Newest-first audit page; audit:read requires tenant-wide scope.' })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: AuditQueryDto) {
    return this.audit.list(user, access, filtersOf(query), query.limit, query.cursor);
  }

  @RequirePermission('audit:read')
  @Post('exports')
  @Header('Cache-Control', 'no-store')
  @ApiCreatedResponse({ description: 'Queues a tenant-wide CSV export.' })
  requestExport(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Body() body: CreateAuditExportDto, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    return this.audit.requestExport(user, access, filtersOf(body), requestMeta(request, response));
  }

  @RequirePermission('audit:read')
  @Get('exports')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'The caller’s audit export jobs, newest first.' })
  listExports(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access) {
    return this.audit.listExports(user, access);
  }

  @RequirePermission('audit:read')
  @Get('exports/:exportId')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'Export status; READY includes a signed URL valid for 15 minutes.' })
  exportStatus(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Param('exportId', new ParseUUIDPipe()) exportId: string) {
    return this.audit.exportStatus(user, access, exportId);
  }
}

function filtersOf(query: AuditQueryDto | CreateAuditExportDto): AuditFilters {
  const filters: AuditFilters = {};
  for (const key of ['from', 'to', 'actorId', 'actorType', 'action', 'entityType', 'entityId'] as const) {
    const value = query[key];
    if (value !== undefined) Object.assign(filters, { [key]: value });
  }
  return filters;
}
