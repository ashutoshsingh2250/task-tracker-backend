import type { Prisma } from '../generated/prisma/client.js';

/** The org units one actor can read, as id sets. Built by ScopeService.orgVisibility. */
export class OrgVisibility {
  static everything(): OrgVisibility {
    return new OrgVisibility(true, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
  }

  constructor(
    readonly all: boolean,
    private readonly legalEntityIds: ReadonlySet<string>,
    private readonly siteIds: ReadonlySet<string>,
    /** Legal entities whose sites are all visible. */
    private readonly siteLegalEntityIds: ReadonlySet<string>,
    private readonly departmentIds: ReadonlySet<string>,
    private readonly teamIds: ReadonlySet<string>,
    /** Departments whose teams are all visible. */
    private readonly teamDepartmentIds: ReadonlySet<string>,
  ) {}

  legalEntityWhere(): Prisma.LegalEntityWhereInput {
    return this.all ? {} : { id: { in: [...this.legalEntityIds] } };
  }

  siteWhere(): Prisma.SiteWhereInput {
    return this.all ? {} : { OR: [{ id: { in: [...this.siteIds] } }, { legalEntityId: { in: [...this.siteLegalEntityIds] } }] };
  }

  departmentWhere(): Prisma.DepartmentWhereInput {
    return this.all ? {} : { id: { in: [...this.departmentIds] } };
  }

  teamWhere(): Prisma.TeamWhereInput {
    return this.all ? {} : { OR: [{ id: { in: [...this.teamIds] } }, { departmentId: { in: [...this.teamDepartmentIds] } }] };
  }

  seesLegalEntity(id: string): boolean {
    return this.all || this.legalEntityIds.has(id);
  }

  seesSite(site: { id: string; legalEntityId: string | null }): boolean {
    return this.all || this.siteIds.has(site.id) || (site.legalEntityId !== null && this.siteLegalEntityIds.has(site.legalEntityId));
  }

  seesDepartment(id: string): boolean {
    return this.all || this.departmentIds.has(id);
  }

  seesTeam(team: { id: string; departmentId: string | null }): boolean {
    return this.all || this.teamIds.has(team.id) || (team.departmentId !== null && this.teamDepartmentIds.has(team.departmentId));
  }
}
