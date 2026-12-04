import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, Res } from '@nestjs/common';
import {
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import { PageQueryDto } from '../common/pagination.js';
import type { Access } from '../rbac/access.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { DepartmentsService } from './departments.service.js';
import { LegalEntitiesService } from './legal-entities.service.js';
import {
  CreateDepartmentDto,
  CreateLegalEntityDto,
  CreateSiteDto,
  CreateTeamDto,
  DepartmentPage,
  DepartmentResponse,
  LegalEntityPage,
  LegalEntityResponse,
  ListDepartmentsQueryDto,
  ListSitesQueryDto,
  ListTeamsQueryDto,
  OrgTreeResponse,
  SitePage,
  SiteResponse,
  TeamPage,
  TeamResponse,
  UpdateDepartmentDto,
  UpdateLegalEntityDto,
  UpdateSiteDto,
  UpdateTeamDto,
} from './org.dto.js';
import { OrgTreeService } from './org-tree.service.js';
import { SitesService } from './sites.service.js';
import { TeamsService } from './teams.service.js';

const IN_USE = { description: 'Something still depends on it (org-unit-in-use); blockers lists what.' };
const NAME_TAKEN = { description: 'Another live unit with the same parent has this name (org-name-taken).' };

@ApiTags('org')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('legal-entities')
export class LegalEntitiesController {
  constructor(private readonly service: LegalEntitiesService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: LegalEntityPage })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: PageQueryDto): Promise<LegalEntityPage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('org:read')
  @Get(':legalEntityId')
  @ApiOkResponse({ type: LegalEntityResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('legalEntityId', uuidParam('legalEntityId')) id: string,
  ): Promise<LegalEntityResponse> {
    return this.service.get(user, access, id);
  }

  @RequirePermission('org:write')
  @Post()
  @ApiCreatedResponse({ type: LegalEntityResponse, description: 'Needs org:write at tenant scope.' })
  @ApiConflictResponse(NAME_TAKEN)
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateLegalEntityDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LegalEntityResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Patch(':legalEntityId')
  @ApiOkResponse({ type: LegalEntityResponse })
  @ApiConflictResponse(NAME_TAKEN)
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('legalEntityId', uuidParam('legalEntityId')) id: string,
    @Body() body: UpdateLegalEntityDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LegalEntityResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Delete(':legalEntityId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the legal entity. Needs org:write at tenant scope.' })
  @ApiConflictResponse(IN_USE)
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('legalEntityId', uuidParam('legalEntityId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, id, requestMeta(request, response));
  }
}

@ApiTags('org')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('sites')
export class SitesController {
  constructor(private readonly service: SitesService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: SitePage })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: ListSitesQueryDto): Promise<SitePage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('org:read')
  @Get(':siteId')
  @ApiOkResponse({ type: SiteResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) id: string,
  ): Promise<SiteResponse> {
    return this.service.get(user, access, id);
  }

  @RequirePermission('org:write')
  @Post()
  @ApiCreatedResponse({ type: SiteResponse, description: 'Needs org:write at tenant scope.' })
  @ApiConflictResponse(NAME_TAKEN)
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateSiteDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SiteResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Patch(':siteId')
  @ApiOkResponse({ type: SiteResponse })
  @ApiConflictResponse({
    description: `${NAME_TAKEN.description} Or the timezone changes after punches were recorded at the site (site-timezone-locked).`,
  })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) id: string,
    @Body() body: UpdateSiteDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SiteResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Delete(':siteId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the site. Needs org:write at tenant scope.' })
  @ApiConflictResponse(IN_USE)
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('siteId', uuidParam('siteId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, id, requestMeta(request, response));
  }
}

@ApiTags('org')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('departments')
export class DepartmentsController {
  constructor(private readonly service: DepartmentsService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: DepartmentPage })
  list(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Query() query: ListDepartmentsQueryDto,
  ): Promise<DepartmentPage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('org:read')
  @Get(':departmentId')
  @ApiOkResponse({ type: DepartmentResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('departmentId', uuidParam('departmentId')) id: string,
  ): Promise<DepartmentResponse> {
    return this.service.get(user, access, id);
  }

  @RequirePermission('org:write')
  @Post()
  @ApiCreatedResponse({ type: DepartmentResponse, description: 'Needs org:write at tenant scope.' })
  @ApiConflictResponse(NAME_TAKEN)
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateDepartmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DepartmentResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Patch(':departmentId')
  @ApiOkResponse({ type: DepartmentResponse, description: 'A move that would create a cycle or nest too deep is rejected (400).' })
  @ApiConflictResponse(NAME_TAKEN)
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('departmentId', uuidParam('departmentId')) id: string,
    @Body() body: UpdateDepartmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<DepartmentResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Delete(':departmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the department. Needs org:write at tenant scope.' })
  @ApiConflictResponse(IN_USE)
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('departmentId', uuidParam('departmentId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, id, requestMeta(request, response));
  }
}

@ApiTags('org')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('teams')
export class TeamsController {
  constructor(private readonly service: TeamsService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: TeamPage })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: ListTeamsQueryDto): Promise<TeamPage> {
    return this.service.list(user, access, query);
  }

  @RequirePermission('org:read')
  @Get(':teamId')
  @ApiOkResponse({ type: TeamResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('teamId', uuidParam('teamId')) id: string,
  ): Promise<TeamResponse> {
    return this.service.get(user, access, id);
  }

  @RequirePermission('org:write')
  @Post()
  @ApiCreatedResponse({ type: TeamResponse, description: 'Needs org:write at tenant scope.' })
  @ApiConflictResponse(NAME_TAKEN)
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateTeamDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TeamResponse> {
    return this.service.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Patch(':teamId')
  @ApiOkResponse({ type: TeamResponse })
  @ApiConflictResponse(NAME_TAKEN)
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('teamId', uuidParam('teamId')) id: string,
    @Body() body: UpdateTeamDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TeamResponse> {
    return this.service.update(user, access, id, body, requestMeta(request, response));
  }

  @RequirePermission('org:write')
  @Delete(':teamId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'Deactivates the team. Needs org:write at tenant scope.' })
  @ApiConflictResponse(IN_USE)
  async deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('teamId', uuidParam('teamId')) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.deactivate(user, access, id, requestMeta(request, response));
  }
}

@ApiTags('org')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('org-tree')
export class OrgTreeController {
  constructor(private readonly service: OrgTreeService) {}

  @RequirePermission('org:read')
  @Get()
  @ApiOkResponse({ type: OrgTreeResponse, description: 'The org structure within the caller’s org:read scope.' })
  tree(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access): Promise<OrgTreeResponse> {
    return this.service.tree(user, access);
  }
}
