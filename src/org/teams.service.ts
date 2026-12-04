import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditOrgChange, cleanName, invalidField, requireSomeField, snapshot } from './org-common.js';
import { type Blocker, OrgNameTakenError, OrgUnitInUseError } from './org.errors.js';
import { OrgRepository, type TeamRecord } from './org.repository.js';

export interface TeamInput {
  name?: string;
  departmentId?: string | null;
  managerId?: string | null;
}

@Injectable()
export class TeamsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: OrgRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(
    ctx: AuthContext,
    access: Access,
    query: { limit?: string; cursor?: string; departmentId?: string },
  ): Promise<Page<TeamRecord>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visible = await this.scope.orgVisibility(tx, access);
      const filter = query.departmentId ? { departmentId: query.departmentId } : {};
      return toPage(await this.repo.listTeams(tx, { AND: [visible.teamWhere(), filter] }, page), page.limit, (row) => row);
    });
  }

  get(ctx: AuthContext, access: Access, id: string): Promise<TeamRecord> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const team = await this.load(tx, id);
      if (!(await this.scope.orgVisibility(tx, access)).seesTeam(team)) {
        throw new OutOfScopeError();
      }
      return team;
    });
  }

  create(ctx: AuthContext, access: Access, input: TeamInput & { name: string }, meta: RequestMeta): Promise<TeamRecord> {
    this.scope.assertOrgWriteAtTenant(access, 'Creating a team');
    const name = cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const departmentId = input.departmentId ?? null;
      const managerId = input.managerId ?? null;
      await this.assertDepartment(tx, departmentId);
      await this.assertManager(tx, managerId);
      if (await this.repo.teamNameTaken(tx, departmentId, name)) {
        throw new OrgNameTakenError('team');
      }
      const team = await this.repo.createTeam(tx, { tenantId: ctx.tenantId, name, departmentId, managerId });
      await auditOrgChange(tx, ctx, meta, { action: 'team.created', entityType: 'Team', entityId: team.id, after: snapshot(team) });
      return team;
    });
  }

  update(ctx: AuthContext, access: Access, id: string, input: TeamInput, meta: RequestMeta): Promise<TeamRecord> {
    requireSomeField(input, ['name', 'departmentId', 'managerId']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      this.scope.assertOrgWrite(access, await this.scope.teamUnit(tx, before));
      const moving = input.departmentId !== undefined && input.departmentId !== before.departmentId;
      const departmentId = input.departmentId === undefined ? before.departmentId : input.departmentId;
      if (moving) {
        this.scope.assertOrgWriteAtTenant(access, 'Moving a team to another department');
        await this.assertDepartment(tx, departmentId);
      }
      if (input.managerId !== undefined) {
        await this.assertManager(tx, input.managerId);
      }
      const name = input.name === undefined ? undefined : cleanName(input.name);
      if ((name !== undefined || moving) && (await this.repo.teamNameTaken(tx, departmentId, name ?? before.name, id))) {
        throw new OrgNameTakenError('team');
      }
      const after = await this.repo.updateTeam(tx, id, {
        name,
        departmentId: moving ? departmentId : undefined,
        managerId: input.managerId,
      });
      await auditOrgChange(tx, ctx, meta, {
        action: 'team.updated',
        entityType: 'Team',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
      });
      return after;
    });
  }

  /** Deactivates (sets deletedAt). Refused while active or invited users or role assignments still point at the team. */
  deactivate(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    this.scope.assertOrgWriteAtTenant(access, 'Deactivating a team');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      await this.repo.lockForUpdate(tx, 'teams', id);
      const blockers: Blocker[] = [
        { kind: 'active-users', count: await this.repo.countActiveUsers(tx, { teamId: id }) },
        { kind: 'role-assignments', count: await this.repo.countRoleAssignments(tx, 'TEAM', id) },
      ];
      const remaining = blockers.filter((blocker) => blocker.count > 0);
      if (remaining.length > 0) {
        throw new OrgUnitInUseError('team', remaining);
      }
      const at = this.clock.now();
      await this.repo.deactivate(tx, 'teams', id, at);
      await auditOrgChange(tx, ctx, meta, {
        action: 'team.deactivated',
        entityType: 'Team',
        entityId: id,
        before: snapshot(before),
        after: { ...snapshot(before), deletedAt: at.toISOString() },
      });
    });
  }

  private async load(tx: TenantTransaction, id: string): Promise<TeamRecord> {
    const team = await this.repo.findTeam(tx, id);
    if (!team) {
      throw new NotFoundError('Team');
    }
    return team;
  }

  private async assertDepartment(tx: TenantTransaction, departmentId: string | null): Promise<void> {
    if (departmentId !== null && !(await this.repo.findDepartment(tx, departmentId))) {
      throw invalidField('departmentId', 'The department does not exist.');
    }
  }

  private async assertManager(tx: TenantTransaction, managerId: string | null): Promise<void> {
    if (managerId !== null && !(await this.repo.findActiveUser(tx, managerId))) {
      throw invalidField('managerId', 'Choose an active user in this tenant.');
    }
  }
}
