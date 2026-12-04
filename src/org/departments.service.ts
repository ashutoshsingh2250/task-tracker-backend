import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditOrgChange, cleanName, invalidField, MAX_DEPARTMENT_DEPTH, requireSomeField, snapshot } from './org-common.js';
import { type Blocker, OrgNameTakenError, OrgUnitInUseError } from './org.errors.js';
import { type DepartmentRecord, OrgRepository } from './org.repository.js';

const TOO_DEEP = `Departments can be nested at most ${MAX_DEPARTMENT_DEPTH} levels deep.`;

@Injectable()
export class DepartmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: OrgRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(
    ctx: AuthContext,
    access: Access,
    query: { limit?: string; cursor?: string; parentId?: string },
  ): Promise<Page<DepartmentRecord>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visible = await this.scope.orgVisibility(tx, access);
      const filter = query.parentId ? { parentId: query.parentId } : {};
      return toPage(await this.repo.listDepartments(tx, { AND: [visible.departmentWhere(), filter] }, page), page.limit, (row) => row);
    });
  }

  get(ctx: AuthContext, access: Access, id: string): Promise<DepartmentRecord> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const department = await this.load(tx, id);
      if (!(await this.scope.orgVisibility(tx, access)).seesDepartment(id)) {
        throw new OutOfScopeError();
      }
      return department;
    });
  }

  create(
    ctx: AuthContext,
    access: Access,
    input: { name: string; parentId?: string | null },
    meta: RequestMeta,
  ): Promise<DepartmentRecord> {
    this.scope.assertOrgWriteAtTenant(access, 'Creating a department');
    const name = cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const parentId = input.parentId ?? null;
      if (parentId !== null && (await this.parentPath(tx, parentId)).length + 1 > MAX_DEPARTMENT_DEPTH) {
        throw invalidField('parentId', TOO_DEEP);
      }
      if (await this.repo.departmentNameTaken(tx, parentId, name)) {
        throw new OrgNameTakenError('department');
      }
      const department = await this.repo.createDepartment(tx, { tenantId: ctx.tenantId, name, parentId });
      await auditOrgChange(tx, ctx, meta, {
        action: 'department.created',
        entityType: 'Department',
        entityId: department.id,
        after: snapshot(department),
      });
      return department;
    });
  }

  update(
    ctx: AuthContext,
    access: Access,
    id: string,
    input: { name?: string; parentId?: string | null },
    meta: RequestMeta,
  ): Promise<DepartmentRecord> {
    requireSomeField(input, ['name', 'parentId']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      this.scope.assertOrgWrite(access, await this.scope.departmentUnit(tx, id));
      const moving = input.parentId !== undefined && input.parentId !== before.parentId;
      const parentId = input.parentId === undefined ? before.parentId : input.parentId;
      if (moving) {
        this.scope.assertOrgWriteAtTenant(access, 'Moving a department');
        await this.assertCanMoveUnder(tx, id, parentId);
      }
      const name = input.name === undefined ? undefined : cleanName(input.name);
      if ((name !== undefined || moving) && (await this.repo.departmentNameTaken(tx, parentId, name ?? before.name, id))) {
        throw new OrgNameTakenError('department');
      }
      const after = await this.repo.updateDepartment(tx, id, { name, parentId: moving ? parentId : undefined });
      await auditOrgChange(tx, ctx, meta, {
        action: 'department.updated',
        entityType: 'Department',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
      });
      return after;
    });
  }

  /** Deactivates (sets deletedAt). Refused while subdepartments, teams, active users, or role assignments remain. */
  deactivate(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    this.scope.assertOrgWriteAtTenant(access, 'Deactivating a department');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      await this.repo.lockForUpdate(tx, 'departments', id);
      const blockers: Blocker[] = [
        { kind: 'departments', count: await this.repo.countSubdepartments(tx, id) },
        { kind: 'teams', count: await this.repo.countTeamsOf(tx, id) },
        { kind: 'active-users', count: await this.repo.countActiveUsers(tx, { departmentId: id }) },
        { kind: 'role-assignments', count: await this.repo.countRoleAssignments(tx, 'DEPARTMENT', id) },
      ];
      const remaining = blockers.filter((blocker) => blocker.count > 0);
      if (remaining.length > 0) {
        throw new OrgUnitInUseError('department', remaining);
      }
      const at = this.clock.now();
      await this.repo.deactivate(tx, 'departments', id, at);
      await auditOrgChange(tx, ctx, meta, {
        action: 'department.deactivated',
        entityType: 'Department',
        entityId: id,
        before: snapshot(before),
        after: { ...snapshot(before), deletedAt: at.toISOString() },
      });
    });
  }

  private async load(tx: TenantTransaction, id: string): Promise<DepartmentRecord> {
    const department = await this.repo.findDepartment(tx, id);
    if (!department) {
      throw new NotFoundError('Department');
    }
    return department;
  }

  /** A live parent department and its ancestors, nearest first. */
  private async parentPath(tx: TenantTransaction, parentId: string): Promise<readonly string[]> {
    if (!(await this.repo.findDepartment(tx, parentId))) {
      throw invalidField('parentId', 'The parent department does not exist.');
    }
    return (await this.scope.departmentUnit(tx, parentId)).departmentPath;
  }

  /** Rejects a move that would create a cycle or nest the department's subtree too deep. */
  private async assertCanMoveUnder(tx: TenantTransaction, id: string, parentId: string | null): Promise<void> {
    if (parentId === null) {
      return;
    }
    const path = await this.parentPath(tx, parentId);
    if (path.includes(id)) {
      throw invalidField('parentId', 'A department cannot be moved under itself or one of its subdepartments.');
    }
    if (path.length + (await this.repo.departmentHeight(tx, id)) > MAX_DEPARTMENT_DEPTH) {
      throw invalidField('parentId', TOO_DEEP);
    }
  }
}
