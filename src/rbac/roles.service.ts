import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { writeAudit } from '../audit/audit.repository.js';
import { RequestValidationError } from '../common/problems.js';
import type { RoleScope } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from './access.js';
import { AccessService } from './access.service.js';
import { isPermission, type Permission, PERMISSIONS } from './permissions.js';
import {
  LastTenantAdminError,
  NotFoundError,
  PermissionDeniedError,
  RoleAssignmentExistsError,
  RoleNameTakenError,
  SystemRoleImmutableError,
} from './rbac.errors.js';
import { type AssignmentRecord, RbacRepository, type RoleRecord } from './rbac.repository.js';
import { ScopeService } from './scope.service.js';

export interface RoleView {
  id: string;
  name: string;
  description: string | null;
  isSystem: boolean;
  systemKey: string | null;
  permissions: string[];
}

export interface AssignmentView {
  id: string;
  userId: string;
  role: RoleView;
  scope: RoleScope;
  scopeId: string | null;
}

export interface RoleInput {
  name?: string;
  description?: string | null;
  permissions?: Permission[];
}

function roleView(role: RoleRecord): RoleView {
  return {
    id: role.id,
    name: role.name,
    description: role.description,
    isSystem: role.isSystem,
    systemKey: role.systemKey,
    permissions: role.permissions.map((p) => p.permission),
  };
}

function assignmentView(assignment: AssignmentRecord): AssignmentView {
  return {
    id: assignment.id,
    userId: assignment.userId,
    role: roleView(assignment.role),
    scope: assignment.scope,
    scopeId: assignment.scopeId,
  };
}

function catalogPermissions(role: RoleRecord): Permission[] {
  return role.permissions.map((p) => p.permission).filter(isPermission);
}

function assignmentSnapshot(assignment: AssignmentRecord) {
  return {
    userId: assignment.userId,
    roleId: assignment.role.id,
    roleName: assignment.role.name,
    systemKey: assignment.role.systemKey,
    scope: assignment.scope,
    scopeId: assignment.scopeId,
  };
}

/**
 * Roles and role assignments. Every write reloads the actor's grants inside its own transaction, so the
 * escalation checks and the change see the same assignments.
 */
@Injectable()
export class RolesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: RbacRepository,
    private readonly access: AccessService,
    private readonly scope: ScopeService,
  ) {}

  listPermissions(): Permission[] {
    return [...PERMISSIONS];
  }

  listRoles(ctx: AuthContext): Promise<RoleView[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => (await this.repo.listRoles(tx)).map(roleView));
  }

  /** Custom roles apply tenant-wide, so creating one needs roles:manage and every listed permission at tenant scope. */
  createRole(ctx: AuthContext, input: Required<Pick<RoleInput, 'name' | 'permissions'>> & RoleInput, meta: RequestMeta) {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const access = await this.access.loadIn(tx, ctx);
      this.assertCanDefineRoles(access, input.permissions);
      const name = input.name.trim();
      await this.assertNameFree(tx, name);
      const role = await this.repo.createRole(tx, {
        tenantId: ctx.tenantId,
        name,
        description: input.description?.trim() || null,
        permissions: [...input.permissions].sort(),
      });
      const view = roleView(role);
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'role.created',
        entityType: 'Role',
        entityId: role.id,
        after: { name: view.name, description: view.description, permissions: view.permissions },
        meta,
      });
      return view;
    });
  }

  updateRole(ctx: AuthContext, roleId: string, input: RoleInput, meta: RequestMeta): Promise<RoleView> {
    if (input.name === undefined && input.description === undefined && input.permissions === undefined) {
      throw new RequestValidationError([{ field: 'name', messages: ['Send name, description, or permissions.'] }]);
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const access = await this.access.loadIn(tx, ctx);
      const role = await this.repo.findRole(tx, roleId);
      if (!role) {
        throw new NotFoundError('Role');
      }
      if (role.isSystem) {
        throw new SystemRoleImmutableError();
      }
      const before = roleView(role);
      const added = (input.permissions ?? []).filter((p) => !before.permissions.includes(p));
      this.assertCanDefineRoles(access, added);

      const name = input.name?.trim();
      if (name !== undefined && name.toLowerCase() !== role.name.toLowerCase()) {
        await this.assertNameFree(tx, name);
      }
      await this.repo.updateRole(tx, roleId, {
        ...(name !== undefined ? { name } : {}),
        ...(input.description !== undefined ? { description: input.description?.trim() || null } : {}),
      });
      if (input.permissions) {
        await this.repo.setRolePermissions(tx, ctx.tenantId, roleId, input.permissions);
      }
      const after = roleView((await this.repo.findRole(tx, roleId))!);
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'role.updated',
        entityType: 'Role',
        entityId: roleId,
        before: { name: before.name, description: before.description, permissions: before.permissions },
        after: { name: after.name, description: after.description, permissions: after.permissions },
        meta,
      });
      return after;
    });
  }

  listAssignments(ctx: AuthContext, access: Access, userId: string): Promise<AssignmentView[]> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'roles:manage', userId);
      return (await this.repo.assignmentsForUser(tx, userId)).map(assignmentView);
    });
  }

  assign(
    ctx: AuthContext,
    input: { userId: string; roleId: string; scope: RoleScope; scopeId?: string | null },
    meta: RequestMeta,
  ): Promise<AssignmentView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const access = await this.access.loadIn(tx, ctx);
      const assignee = await this.scope.assertUser(tx, access, 'roles:manage', input.userId);
      const role = await this.repo.findRole(tx, input.roleId);
      if (!role) {
        throw new NotFoundError('Role');
      }
      const target = await this.scope.resolveTarget(tx, input.scope, input.scopeId ?? null);
      await this.scope.assertCanAssign(tx, access, assignee, target, catalogPermissions(role));
      const data = { userId: input.userId, roleId: role.id, scope: target.scope, scopeId: target.scopeId };
      if (await this.repo.findDuplicateAssignment(tx, data)) {
        throw new RoleAssignmentExistsError();
      }
      const assignment = await this.repo.createAssignment(tx, { tenantId: ctx.tenantId, ...data });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'role_assignment.created',
        entityType: 'RoleAssignment',
        entityId: assignment.id,
        after: assignmentSnapshot(assignment),
        meta,
      });
      return assignmentView(assignment);
    });
  }

  /** Removing needs the same power as granting. The last active Tenant Admin cannot be removed. */
  removeAssignment(ctx: AuthContext, assignmentId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockTenant(tx, ctx.tenantId);
      const access = await this.access.loadIn(tx, ctx);
      const assignment = await this.repo.findAssignment(tx, assignmentId);
      if (!assignment) {
        throw new NotFoundError('Role assignment');
      }
      const assignee = await this.scope.assertUser(tx, access, 'roles:manage', assignment.userId);
      const target = await this.scope.describeTarget(tx, assignment.scope, assignment.scopeId);
      await this.scope.assertCanAssign(tx, access, assignee, target, catalogPermissions(assignment.role));
      await this.assertNotLastTenantAdmin(tx, assignment, assignee.status);
      await this.repo.deleteAssignment(tx, assignmentId);
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'role_assignment.deleted',
        entityType: 'RoleAssignment',
        entityId: assignmentId,
        before: assignmentSnapshot(assignment),
        meta,
      });
    });
  }

  /**
   * Gives new users the system Employee role at SELF scope (docs/DECISIONS.md), in the caller's transaction.
   * The caller audits it with the user's creation. Returns the assignment id for each user.
   */
  async assignDefaultRole(tx: TenantTransaction, tenantId: string, userIds: readonly string[]): Promise<Map<string, string>> {
    const role = await this.repo.findSystemRoleId(tx, 'EMPLOYEE');
    if (!role) {
      throw new Error(`Tenant ${tenantId} has no Employee role. Run npm run roles:sync.`);
    }
    const rows = userIds.map((userId) => ({ id: randomUUID(), tenantId, userId, roleId: role.id, scope: 'SELF' as const, scopeId: null }));
    await this.repo.createAssignments(tx, rows);
    return new Map(rows.map((row) => [row.userId, row.id]));
  }

  /** Serializes everything that could leave the tenant without an active Tenant Admin. Call it first. */
  lockTenantAdmins(tx: TenantTransaction, tenantId: string): Promise<void> {
    return this.repo.lockTenant(tx, tenantId);
  }

  /** Before a user stops being active: refuses when they are the last active Tenant Admin. Needs lockTenantAdmins. */
  async assertNotLastTenantAdminUser(tx: TenantTransaction, userId: string, userStatus: string): Promise<void> {
    for (const assignment of await this.repo.assignmentsForUser(tx, userId)) {
      await this.assertNotLastTenantAdmin(tx, assignment, userStatus);
    }
  }

  /**
   * Call with the tenant row locked (repo.lockTenant) before anything that ends a Tenant Admin assignment or
   * makes its user inactive, so two concurrent removals cannot both pass.
   */
  async assertNotLastTenantAdmin(tx: TenantTransaction, assignment: AssignmentRecord, userStatus: string): Promise<void> {
    const isActiveTenantAdmin =
      assignment.role.systemKey === 'TENANT_ADMIN' && assignment.scope === 'TENANT' && userStatus === 'ACTIVE';
    if (isActiveTenantAdmin && (await this.repo.countActiveTenantAdmins(tx, assignment.id)) === 0) {
      throw new LastTenantAdminError();
    }
  }

  private assertCanDefineRoles(access: Access, permissions: readonly Permission[]): void {
    if (!access.hasAtTenant('roles:manage')) {
      throw new PermissionDeniedError('Roles apply tenant-wide, so defining one needs roles:manage at tenant scope.');
    }
    const missing = permissions.filter((permission) => !access.hasAtTenant(permission));
    if (missing.length > 0) {
      throw new PermissionDeniedError(`You can only grant permissions you hold tenant-wide. Missing: ${missing.join(', ')}.`);
    }
  }

  private async assertNameFree(tx: TenantTransaction, name: string): Promise<void> {
    if (await this.repo.findRoleByName(tx, name)) {
      throw new RoleNameTakenError();
    }
  }
}
