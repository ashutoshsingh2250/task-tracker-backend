import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../auth/auth-context.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { ScopeService } from '../rbac/scope.service.js';
import type { OrgTreeDepartment, OrgTreeLegalEntity, OrgTreeResponse, OrgTreeSite, OrgTreeTeam } from './org.dto.js';
import { OrgRepository } from './org.repository.js';

/**
 * The org structure the caller can read, as two trees: legal entities with their sites, and departments with
 * their subdepartments and teams. A visible unit whose parent is not visible is listed at the top level, so
 * the tree never reveals units outside the caller's scope.
 */
@Injectable()
export class OrgTreeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: OrgRepository,
    private readonly scope: ScopeService,
  ) {}

  tree(ctx: AuthContext, access: Access): Promise<OrgTreeResponse> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visible = await this.scope.orgVisibility(tx, access);
      const units = await this.repo.treeUnits(tx, {
        legalEntities: visible.legalEntityWhere(),
        sites: visible.siteWhere(),
        departments: visible.departmentWhere(),
        teams: visible.teamWhere(),
      });

      const entities = new Map<string, OrgTreeLegalEntity>(
        units.legalEntities.map((entity) => [entity.id, { id: entity.id, name: entity.name, sites: [] }]),
      );
      const looseSites: OrgTreeSite[] = [];
      for (const site of units.sites) {
        const node = { id: site.id, name: site.name, timezone: site.timezone };
        const parent = site.legalEntityId ? entities.get(site.legalEntityId) : undefined;
        (parent ? parent.sites : looseSites).push(node);
      }

      const departments = new Map<string, OrgTreeDepartment>(
        units.departments.map((department) => [department.id, { id: department.id, name: department.name, departments: [], teams: [] }]),
      );
      const rootDepartments: OrgTreeDepartment[] = [];
      for (const department of units.departments) {
        const node = departments.get(department.id)!;
        const parent = department.parentId ? departments.get(department.parentId) : undefined;
        (parent ? parent.departments : rootDepartments).push(node);
      }
      const looseTeams: OrgTreeTeam[] = [];
      for (const team of units.teams) {
        const node = { id: team.id, name: team.name, managerId: team.managerId };
        const parent = team.departmentId ? departments.get(team.departmentId) : undefined;
        (parent ? parent.teams : looseTeams).push(node);
      }

      return { legalEntities: [...entities.values()], sites: looseSites, departments: rootDepartments, teams: looseTeams };
    });
  }
}
