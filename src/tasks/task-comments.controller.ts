import { Controller, Delete, Get, Param, Patch, Post, Query, Req, Res, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiConflictResponse, ApiCookieAuth, ApiCreatedResponse, ApiForbiddenResponse, ApiNoContentResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, IsIn, Max, Min } from 'class-validator';
import type { Request, Response } from 'express';
import { type AuthContext, CurrentUser, requestMeta } from '../auth/auth-context.js';
import { CurrentAccess, RequirePermission } from '../rbac/rbac.decorators.js';
import type { Access } from '../rbac/access.js';
import { TaskCommentsService } from './task-comments.service.js';
import { TaskAttachmentsService } from './task-attachments.service.js';
import { COMMENT_BODY_MAX_LENGTH, MAX_ATTACHMENT_BYTES } from './task-rules.js';

const COMMENT_NOT_VISIBLE = 'No such task in your tenant, or you cannot see it.';

export class CreateCommentDto {
  @IsString()
  body!: string;
}

export class UpdateCommentDto {
  @IsString()
  body!: string;
}

export class CommentResponse {
  id!: string;
  taskId!: string;
  authorId!: string | null;
  body!: string;
  mentionedUserIds!: string[];
  deletedAt!: string | null;
  createdAt!: string;
  updatedAt!: string;
}

export class CommentListResponse {
  items!: CommentResponse[];
  nextCursor!: string | null;
}

export class CreateAttachmentDto {
  @IsString()
  fileName!: string;

  @IsString()
  contentType!: string;

  @Min(1)
  @Max(MAX_ATTACHMENT_BYTES)
  sizeBytes!: number;
}

export class AttachmentResponse {
  id!: string;
  taskId!: string;
  fileName!: string;
  contentType!: string;
  sizeBytes!: number;
  objectKey!: string;
  uploadedById!: string;
  deletedAt!: string | null;
  createdAt!: string;
  updatedAt!: string;
}

@ApiTags('tasks')
@ApiCookieAuth('session')
@Controller('tasks')
export class TaskCommentsController {
  constructor(private readonly service: TaskCommentsService) {}

  @RequirePermission('tasks:read')
  @Post(':taskId/comments')
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId') taskId: string,
    @Body() body: CreateCommentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CommentResponse> {
    return this.service.create(user, access, taskId, body.body, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Get(':taskId/comments')
  list(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId') taskId: string,
    @Query() query: { limit?: string; cursor?: string },
  ): Promise<CommentListResponse> {
    return this.service.list(user, access, taskId, query);
  }

  @RequirePermission('tasks:read')
  @Patch('comments/:commentId')
  update(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('commentId') commentId: string,
    @Body() body: UpdateCommentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CommentResponse> {
    return this.service.update(user, access, commentId, body.body, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Delete('comments/:commentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('commentId') commentId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.remove(user, access, commentId, requestMeta(request, response));
    response.status(HttpStatus.NO_CONTENT).send();
  }
}

@ApiTags('tasks')
@ApiCookieAuth('session')
@Controller('tasks')
export class TaskAttachmentsController {
  constructor(private readonly service: TaskAttachmentsService) {}

  @RequirePermission('tasks:read')
  @Post(':taskId/attachments/url')
  create(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId') taskId: string,
    @Body() body: CreateAttachmentDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AttachmentResponse> {
    return this.service.register(user, access, taskId, body, requestMeta(request, response));
  }

  @RequirePermission('tasks:read')
  @Get(':taskId/attachments')
  list(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('taskId') taskId: string,
  ): Promise<AttachmentResponse[]> {
    return this.service.list(user, access, taskId);
  }

  @RequirePermission('tasks:read')
  @Delete('attachments/:attachmentId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(
    @CurrentUser() user: AuthContext,
    @CurrentAccess() access: Access,
    @Param('attachmentId') attachmentId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.service.remove(user, access, attachmentId, requestMeta(request, response));
    response.status(HttpStatus.NO_CONTENT).send();
  }
}
