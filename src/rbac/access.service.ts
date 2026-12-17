import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../auth/auth-context.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { Access, type Grant } from './access.js';
import { isPermission } from './permissions.js';
import { type AssignmentRecord, RbacRepository } from './rbac.repository.js';
import { SYSTEM_ROLE_KEYS, type SystemRoleKey } from './system-roles.js';

const SYSTEM_KEYS: ReadonlySet<string> = new Set(SYSTEM_ROLE_KEYS);

export function toGrant(assignment: AssignmentRecord): Grant {
  const { role } = assignment;
  return {
    assignmentId: assignment.id,
    roleId: role.id,
    roleName: role.name,
    systemKey: role.systemKey && SYSTEM_KEYS.has(role.systemKey) ? (role.systemKey as SystemRoleKey) : null,
    scope: assignment.scope,
    scopeId: assignment.scopeId,
    // A key dropped from the catalog grants nothing, even if a row still names it.
    permissions: role.permissions.map((p) => p.permission).filter(isPermission),
  };
}

/**
 * Loads the actor's grants from the database. There is no cache: a request reads the current assignments,
 * so a role change applies to the next request (docs/DECISIONS.md, "Permission loading").
 */
@Injectable()
export class AccessService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: RbacRepository,
  ) {}

  load(ctx: AuthContext): Promise<Access> {
    return this.prisma.withTenant(ctx.tenantId, (tx) => this.loadIn(tx, ctx));
  }

  /** The signed-in user's effective permissions and scopes, for UI hints (GET /auth/me). */
  me(ctx: AuthContext) {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const user = await this.repo.findUserSummary(tx, ctx.userId);
      if (!user) {
        throw new Error('Authenticated user not found');
      }
      const access = await this.loadIn(tx, ctx);
      return {
        userId: user.id,
        tenantId: ctx.tenantId,
        tenantName: user.tenant.name,
        name: user.name,
        email: user.email,
        mfaEnabled: user.mfaEnabledAt !== null,
        permissions: access.permissions(),
        grants: access.grants.map((grant) => ({
          roleId: grant.roleId,
          roleName: grant.roleName,
          systemKey: grant.systemKey,
          scope: grant.scope,
          scopeId: grant.scopeId,
          permissions: [...grant.permissions],
        })),
      };
    });
  }

  /** For writes that must check grants in the same transaction as the change. */
  async loadIn(tx: TenantTransaction, ctx: Pick<AuthContext, 'userId' | 'tenantId'>): Promise<Access> {
    const assignments = await this.repo.assignmentsForUser(tx, ctx.userId);
    return new Access(ctx.userId, ctx.tenantId, assignments.map(toGrant));
  }
}
