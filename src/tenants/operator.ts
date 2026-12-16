import { timingSafeEqual } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Header, Inject, Injectable, Module, Post, UseGuards, ValidationPipe, type CanActivate, type ExecutionContext, type INestApplication } from '@nestjs/common';
import { ApiBearerAuth, ApiCreatedResponse, ApiOkResponse, ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { Public } from '../auth/auth-context.js';
import { ProblemDetailsFilter } from '../common/problem-details.filter.js';
import { validationErrorFactory } from '../common/problems.js';
import { Prisma, type PrismaClient } from '../generated/prisma/client.js';
import { runInTenant } from '../prisma/prisma.service.js';
import type { InvitationDispatcher } from '../users/invitation/invitation.js';
import { createTenant, InvalidTenantInputError } from './create-tenant.js';

export const operatorOrigin = 'http://127.0.0.1:3000';
export const operatorConfig = Symbol('operator');
export interface OperatorConfig {
  owner: PrismaClient;
  invitations: InvitationDispatcher;
  key: string;
}

@Injectable()
class OperatorGuard implements CanActivate {
  constructor(@Inject(operatorConfig) private readonly config: OperatorConfig) {}

  canActivate(context: ExecutionContext) {
    const { headers } = context.switchToHttp().getRequest<Request>();
    const actual = Buffer.from(headers.authorization ?? '');
    const expected = Buffer.from(`Bearer ${this.config.key}`);
    if (headers.origin !== operatorOrigin || headers.host !== '127.0.0.1:4010' || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new ForbiddenException();
    }
    return true;
  }
}

class ProvisionTenantDto {
  @ApiProperty() @IsString() @MaxLength(200) name!: string;
  @ApiProperty() @IsString() @MaxLength(63) slug!: string;
  @ApiProperty() @IsString() @MaxLength(100) timezone!: string;
  @ApiProperty() @IsString() @MaxLength(200) adminName!: string;
  @ApiProperty() @IsEmail() @MaxLength(254) adminEmail!: string;
}

class OperatorTenant {
  @ApiProperty() name!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() timezone!: string;
}

class ProvisionedTenant extends OperatorTenant {
  @ApiProperty() invitationQueued!: boolean;
}

@Injectable()
export class OperatorService {
  constructor(@Inject(operatorConfig) private readonly config: OperatorConfig) {}

  async list() {
    const { owner } = this.config;
    const ids = await owner.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM public.active_tenant_ids() AS id`;
    const tenants: OperatorTenant[] = [];
    for (const { id } of ids) {
      const tenant = await runInTenant(owner, id, (tx) => tx.tenant.findFirst({
        where: { id, status: 'ACTIVE' }, select: { name: true, slug: true, timezone: true },
      }));
      if (tenant) tenants.push(tenant);
    }
    return tenants.sort((a, b) => a.slug.localeCompare(b.slug));
  }

  async provision(input: ProvisionTenantDto): Promise<ProvisionedTenant> {
    let tenant;
    try {
      tenant = await createTenant(this.config.owner, {
        name: input.name, slug: input.slug, timezone: input.timezone, admin: { name: input.adminName, email: input.adminEmail },
      });
    } catch (error) {
      if (error instanceof InvalidTenantInputError) throw new BadRequestException();
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') throw new ConflictException();
      throw error;
    }
    const { name, slug, timezone, adminUserId } = tenant;
    const invitationQueued = adminUserId !== null && await this.config.invitations.dispatch({ tenantId: tenant.id, userId: adminUserId }).then(() => true, () => false);
    return { name, slug, timezone, invitationQueued };
  }
}

// Runs only in the owner CLI process. Tenant cookies never grant operator access.
@Controller('operator/tenants')
@ApiBearerAuth('operator')
@UseGuards(OperatorGuard)
class OperatorController {
  constructor(@Inject(OperatorService) private readonly service: OperatorService) {}

  @Public()
  @Get()
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ type: [OperatorTenant] })
  list() { return this.service.list(); }

  @Public()
  @Post()
  @Header('Cache-Control', 'no-store')
  @ApiCreatedResponse({ type: ProvisionedTenant })
  create(@Body() input: ProvisionTenantDto) { return this.service.provision(input); }
}

@Module({ controllers: [OperatorController], providers: [OperatorGuard, OperatorService] })
export class OperatorModule {
  static register(config: OperatorConfig | null) {
    return { module: OperatorModule, providers: [{ provide: operatorConfig, useValue: config }] };
  }
}

export function configureOperator(app: INestApplication) {
  app.enableCors({ origin: operatorOrigin, methods: ['GET', 'POST'], allowedHeaders: ['Authorization', 'Content-Type'] });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, exceptionFactory: validationErrorFactory }));
  app.useGlobalFilters(new ProblemDetailsFilter());
}
