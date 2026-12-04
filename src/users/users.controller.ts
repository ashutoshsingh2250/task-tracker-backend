import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBody,
  ApiConsumes,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiOkResponse,
  ApiProduces,
  ApiTags,
  type ApiBodyOptions,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { SESSION_COOKIE } from '../auth/session-cookie.js';
import type { Access } from '../rbac/access.js';
import { uuidParam } from '../rbac/rbac.dto.js';
import { AnyAuthenticated, CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import { CsvUploadInterceptor } from './import/csv-upload.interceptor.js';
import { IMPORT_COLUMNS, IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, type UploadedCsv, UserImportService } from './import/user-import.service.js';
import { SelfServiceService } from './self-service.service.js';
import {
  ApplyImportDto,
  CreateUserDto,
  DeactivateUserDto,
  DirectoryPageResponse,
  DirectoryQueryDto,
  ImportApplyResponse,
  ImportDryRunResponse,
  InvitationResponse,
  ListUsersQueryDto,
  MyContextResponse,
  MyProfileResponse,
  UpdateMeDto,
  UpdateUserDto,
  UserPageResponse,
  UserResponse,
} from './users.dto.js';
import { UsersService } from './users.service.js';

const CSV_FILE_DESCRIPTION = `UTF-8 CSV, at most ${IMPORT_MAX_BYTES / (1024 * 1024)} MB and ${IMPORT_MAX_ROWS} rows. Header: ${IMPORT_COLUMNS.join(',')}`;

const CSV_UPLOAD: ApiBodyOptions = {
  schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: CSV_FILE_DESCRIPTION } } },
};

const CSV_APPLY: ApiBodyOptions = {
  schema: {
    type: 'object',
    required: ['file', 'planId'],
    properties: {
      file: { type: 'string', format: 'binary', description: CSV_FILE_DESCRIPTION },
      planId: { type: 'string', format: 'uuid' },
    },
  },
};

/**
 * Routes with a fixed path come before /users/:userId, which Express would otherwise match first. They are
 * registered in the order they are declared.
 */
@ApiTags('users')
@ApiCookieAuth(SESSION_COOKIE)
@Controller('users')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly self: SelfServiceService,
    private readonly imports: UserImportService,
  ) {}

  @AnyAuthenticated()
  @Get('directory')
  @ApiOkResponse({ type: DirectoryPageResponse, description: 'Active people in your tenant: id and display name only.' })
  directory(@CurrentUser() user: AuthContext, @Query() query: DirectoryQueryDto): Promise<DirectoryPageResponse> {
    return this.self.directory(user, query);
  }

  @AnyAuthenticated()
  @Get('me/context')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: MyContextResponse, description: 'Your own site, team, manager, and site geofences, for the Today screen.' })
  myContext(@CurrentUser() user: AuthContext): Promise<MyContextResponse> {
    return this.self.context(user);
  }

  @AnyAuthenticated()
  @Patch('me')
  @ApiOkResponse({ type: MyProfileResponse, description: 'Only name, phone, locale, and timezone. Other fields are rejected (400).' })
  updateMe(
    @CurrentUser() user: AuthContext,
    @Body() body: UpdateMeDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<MyProfileResponse> {
    return this.self.updateMe(user, body, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Get('import/template')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="users-import-template.csv"')
  @ApiProduces('text/csv')
  @ApiOkResponse({ description: 'The CSV header row the import expects.', schema: { type: 'string' } })
  template(): string {
    return this.imports.template();
  }

  @RequirePermission('users:write')
  @Post('import/dry-run')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(CsvUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody(CSV_UPLOAD)
  @ApiOkResponse({ type: ImportDryRunResponse, description: 'Errors per row, and a planId when every row is valid. Nothing is created.' })
  dryRun(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @UploadedFile() file: UploadedCsv | undefined,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ImportDryRunResponse> {
    return this.imports.dryRun(user, access, file, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post('import/apply')
  @UseInterceptors(CsvUploadInterceptor)
  @ApiConsumes('multipart/form-data')
  @ApiBody(CSV_APPLY)
  @ApiCreatedResponse({
    type: ImportApplyResponse,
    description: 'Creates every user in the plan or none. The file must be the one the dry run checked (409 otherwise).',
  })
  apply(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @UploadedFile() file: UploadedCsv | undefined,
    @Body() body: ApplyImportDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ImportApplyResponse> {
    return this.imports.apply(user, access, file, body.planId, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post('import/error-report')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(CsvUploadInterceptor)
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="users-import-errors.csv"')
  @ApiConsumes('multipart/form-data')
  @ApiBody(CSV_UPLOAD)
  @ApiProduces('text/csv')
  @ApiOkResponse({ description: 'The rows with errors, with a row and an errors column. Formula-like cells are neutralized.', schema: { type: 'string' } })
  errorReport(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @UploadedFile() file: UploadedCsv | undefined,
  ): Promise<string> {
    return this.imports.errorReport(user, access, file);
  }

  @RequirePermission('users:read')
  @Get()
  @ApiOkResponse({ type: UserPageResponse, description: 'Full profiles where your users:write reaches; the limited projection elsewhere.' })
  list(@CurrentUser() user: AuthContext, @CurrentAccess() access: Access, @Query() query: ListUsersQueryDto): Promise<UserPageResponse> {
    return this.users.list(user, access, query);
  }

  @RequirePermission('users:write')
  @Post()
  @ApiCreatedResponse({ type: UserResponse, description: 'Creates an INVITED user with the Employee role and emails an invitation.' })
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Body() body: CreateUserDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UserResponse> {
    return this.users.create(user, access, body, requestMeta(request, response));
  }

  @RequirePermission('users:read')
  @Get(':userId')
  @ApiOkResponse({ type: UserResponse })
  get(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
  ): Promise<UserResponse> {
    return this.users.get(user, access, userId);
  }

  @RequirePermission('users:write')
  @Patch(':userId')
  @ApiOkResponse({ type: UserResponse })
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: UpdateUserDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UserResponse> {
    return this.users.update(user, access, userId, body, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post(':userId/deactivate')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({
    type: UserResponse,
    description: 'Revokes sessions and codes. 409 for the last active Tenant Admin, for yourself, and while direct reports or managed teams remain.',
  })
  deactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Body() body: DeactivateUserDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UserResponse> {
    return this.users.deactivate(user, access, userId, body, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post(':userId/reactivate')
  @HttpCode(HttpStatus.OK)
  @ApiOkResponse({ type: UserResponse, description: 'ACTIVE again, or INVITED with a new invitation if the user never set a password.' })
  reactivate(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<UserResponse> {
    return this.users.reactivate(user, access, userId, requestMeta(request, response));
  }

  @RequirePermission('users:write')
  @Post(':userId/invitation')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiAcceptedResponse({ type: InvitationResponse, description: 'Queues a new invitation email. Limited per user (429).' })
  resendInvitation(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('userId', uuidParam('userId')) userId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<InvitationResponse> {
    return this.users.resendInvitation(user, access, userId, requestMeta(request, response));
  }
}
