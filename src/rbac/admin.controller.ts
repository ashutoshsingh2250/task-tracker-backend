import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, Patch, Post, Req, Res } from '@nestjs/common';
import {
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from './access.js';
import {
  AccountActionResponse,
  CreateRoleAssignmentDto,
  CreateRoleDto,
  PermissionCatalogResponse,
  RoleAssignmentResponse,
  RoleResponse,
  UpdateRoleDto,
  uuidParam,
} from './rbac.dto.js';
import { CurrentAccess, RequirePermission } from './rbac.decorators.js';
import { RolesService } from './roles.service.js';
import { UserAdminService } from './user-admin.service.js';

@ApiTags('admin')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly roles: RolesService,
    private readonly users: UserAdminService,
  ) {}

  @RequirePermission('roles:manage')
  @Get('permissions')
  @ApiOkResponse({ type: PermissionCatalogResponse })
  permissions(): PermissionCatalogResponse {
    return { permissions: this.roles.listPermissions() };
  }

  @RequirePermission('roles:manage')
  @Get('roles')
  @ApiOkResponse({ type: [RoleResponse] })
  listRoles(@CurrentUser() user: AuthContext): Promise<RoleResponse[]> {
    return this.roles.listRoles(user);
  }

  @RequirePermission('roles:manage')
  @Post('roles')
  @ApiCreatedResponse({ type: RoleResponse })
  createRole(
    @CurrentUser() user: AuthContext,
    @Body() body: CreateRoleDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RoleResponse> {
    return this.roles.createRole(user, body, requestMeta(request, response));
  }

  @RequirePermission('roles:manage')
  @Patch('roles/:roleId')
  @ApiOkResponse({ type: RoleResponse, description: 'System roles cannot be changed (409).' })
  updateRole(
    @CurrentUser() user: AuthContext,
    @Param('roleId', uuidParam('roleId')) roleId: string,
    @Body() body: UpdateRoleDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RoleResponse> {
    return this.roles.updateRole(user, roleId, body, requestMeta(request, response));
  }

  @RequirePermission('roles:manage')
  @Get('users/:userId/role-assignments')
  @ApiOkResponse({ type: [RoleAssignmentResponse] })
  listAssignments(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<RoleAssignmentResponse[]> {
    return this.roles.listAssignments(user, access, userId);
  }

  @RequirePermission('roles:manage')
  @Post('role-assignments')
  @ApiCreatedResponse({ type: RoleAssignmentResponse })
  assign(
    @CurrentUser() user: AuthContext,
    @Body() body: CreateRoleAssignmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RoleAssignmentResponse> {
    return this.roles.assign(user, body, requestMeta(request, response));
  }

  @RequirePermission('roles:manage')
  @Delete('role-assignments/:assignmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiNoContentResponse({ description: 'The last active Tenant Admin cannot be removed (409).' })
  async removeAssignment(
    @CurrentUser() user: AuthContext,
    @Param('assignmentId', uuidParam('assignmentId')) assignmentId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.roles.removeAssignment(user, assignmentId, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post('users/:userId/unlock')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AccountActionResponse })
  async unlock(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AccountActionResponse> {
    return { result: await this.users.unlock(user, access, userId, requestMeta(request, response)) };
  }

  @RequirePermission('users:write')
  @Post('users/:userId/mfa-reset')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: AccountActionResponse, description: 'Turns MFA off and signs the user out everywhere.' })
  async resetMfa(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AccountActionResponse> {
    return { result: await this.users.resetMfa(user, access, userId, requestMeta(request, response)) };
  }
}
