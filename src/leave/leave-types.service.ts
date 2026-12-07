import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import type { Prisma, LeaveAccrual } from '../generated/prisma/client.js';
import { requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { LeaveTypeInUseError, LeaveTypeInactiveError, LeaveTypeRequiredError, LeaveTypeNameTakenError } from './leave.errors.js';
import { type LeaveTypeRecord, LeaveRepository } from './leave.repository.js';

export const MAX_ACCRUAL_DAYS = 100;

export interface LeaveTypeInput {
  name?: string;
  code?: string;
  accrual?: LeaveAccrual;
  accrualDays?: number;
  allowHalfDay?: boolean;
  requiresHrApproval?: boolean;
  active?: boolean;
}

export interface LeaveTypeView {
  id: string;
  name: string;
  code: string;
  accrual: LeaveAccrual;
  accrualDays: number;
  allowHalfDay: boolean;
  requiresHrApproval: boolean;
  active: boolean;
  createdAt: string;
  updatedAt: string;
}

/**
 * Leave types, per tenant (PROJECT_SPEC.md Section 8.5; docs/DECISIONS.md, "Leave choices"). A type defines
 * the accrual rule and whether a request needs the manager then HR, and whether half days are allowed. Any
 * leave reader lists the live types; changes need settings:write at tenant scope, the same as task statuses.
 */
@Injectable()
export class LeaveTypesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeaveRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(ctx: AuthContext, includeInactive: boolean): Promise<LeaveTypeView[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => (await this.repo.listTypes(tx, includeInactive)).map(typeView));
  }

  async create(ctx: AuthContext, access: Access, input: { name: string; code: string; accrual: LeaveAccrual; accrualDays: number; allowHalfDay?: boolean; requiresHrApproval?: boolean }, meta: RequestMeta): Promise<LeaveTypeView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      this.scope.assertAtTenant(access, 'settings:write', 'Changing leave types');
      await this.repo.lockTypes(tx, ctx.tenantId);
      if (await this.repo.codeTaken(tx, input.code)) {
        throw new LeaveTypeNameTakenError('code');
      }
      const created = await this.repo.createType(tx, {
        tenantId: ctx.tenantId,
        name: input.name,
        code: input.code,
        accrual: input.accrual,
        accrualDays: input.accrualDays,
        allowHalfDay: input.allowHalfDay ?? true,
        requiresHrApproval: input.requiresHrApproval ?? false,
        createdAt: this.clock.now(),
      });
      await this.audit(tx, ctx, meta, 'leave_type.created', created.id, undefined, typeSnapshot(created));
      return typeView(created);
    });
  }

  async update(ctx: AuthContext, access: Access, typeId: string, input: LeaveTypeInput, meta: RequestMeta): Promise<LeaveTypeView> {
    requireSomeField(input, ['name', 'code', 'accrual', 'accrualDays', 'allowHalfDay', 'requiresHrApproval', 'active']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      this.scope.assertAtTenant(access, 'settings:write', 'Changing leave types');
      await this.repo.lockTypes(tx, ctx.tenantId);
      const current = await this.repo.findType(tx, typeId);
      if (!current) {
        throw new NotFoundError('Leave type');
      }
      if (!current.active) {
        throw new LeaveTypeInactiveError();
      }
      const nextCode = input.code ?? current.code;
      if (nextCode !== current.code && (await this.repo.codeTaken(tx, nextCode, current.id))) {
        throw new LeaveTypeNameTakenError('code');
      }
      const next: { name?: string; code?: string; accrual?: LeaveAccrual; accrualDays?: number; allowHalfDay?: boolean; requiresHrApproval?: boolean } = {};
      if (input.name !== undefined && input.name !== current.name) {
        next.name = input.name;
      }
      if (input.code !== undefined && input.code !== current.code) {
        next.code = input.code;
      }
      if (input.accrual !== undefined && input.accrual !== current.accrual) {
        next.accrual = input.accrual;
      }
      if (input.accrualDays !== undefined && input.accrualDays !== current.accrualDays.toNumber()) {
        next.accrualDays = input.accrualDays;
      }
      if (input.allowHalfDay !== undefined && input.allowHalfDay !== current.allowHalfDay) {
        next.allowHalfDay = input.allowHalfDay;
      }
      if (input.requiresHrApproval !== undefined && input.requiresHrApproval !== current.requiresHrApproval) {
        next.requiresHrApproval = input.requiresHrApproval;
      }
      let after = current;
      if (Object.keys(next).length > 0) {
        after = await this.repo.updateType(tx, typeId, next);
      }
      if (Object.keys(next).length > 0) {
        await this.audit(tx, ctx, meta, 'leave_type.updated', typeId, typeSnapshot(current), typeSnapshot(after));
      }
      return typeView(after);
    });
  }

  /**
   * Deactivates a type. Refused while any leave request uses it (they would lose their type) and when the
   * tenant would be left without an active leave type.
   */
  deactivate(ctx: AuthContext, access: Access, typeId: string, meta: RequestMeta): Promise<LeaveTypeView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      this.scope.assertAtTenant(access, 'settings:write', 'Changing leave types');
      await this.repo.lockTypes(tx, ctx.tenantId);
      const current = await this.repo.findType(tx, typeId);
      if (!current) {
        throw new NotFoundError('Leave type');
      }
      if (!current.active) {
        throw new LeaveTypeInactiveError();
      }
      const using = await this.repo.requestsUsingType(tx, typeId);
      if (using > 0) {
        throw new LeaveTypeInUseError(using);
      }
      const remaining = (await this.repo.listTypes(tx, false)).filter((type) => type.id !== typeId);
      if (remaining.length === 0) {
        throw new LeaveTypeRequiredError();
      }
      const after = await this.repo.updateType(tx, typeId, { active: false });
      await this.audit(tx, ctx, meta, 'leave_type.deactivated', typeId, typeSnapshot(current), typeSnapshot(after));
      return typeView(after);
    });
  }

  private audit(
    tx: TenantTransaction,
    ctx: AuthContext,
    meta: RequestMeta,
    action: string,
    entityId: string,
    before: Prisma.InputJsonObject | undefined,
    after: Prisma.InputJsonObject,
  ): Promise<void> {
    return writeAudit(tx, { tenantId: ctx.tenantId, actorType: 'USER', actorId: ctx.userId, action, entityType: 'LeaveType', entityId, before, after, meta });
  }
}

function typeView(type: LeaveTypeRecord): LeaveTypeView {
  return {
    id: type.id,
    name: type.name,
    code: type.code,
    accrual: type.accrual,
    accrualDays: type.accrualDays.toNumber(),
    allowHalfDay: type.allowHalfDay,
    requiresHrApproval: type.requiresHrApproval,
    active: type.active,
    createdAt: type.createdAt.toISOString(),
    updatedAt: type.updatedAt.toISOString(),
  };
}

function typeSnapshot(type: LeaveTypeRecord): Prisma.InputJsonObject {
  return {
    name: type.name,
    code: type.code,
    accrual: type.accrual,
    accrualDays: type.accrualDays.toNumber(),
    allowHalfDay: type.allowHalfDay,
    requiresHrApproval: type.requiresHrApproval,
    active: type.active,
  };
}
