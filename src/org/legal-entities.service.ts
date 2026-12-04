import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditOrgChange, cleanName, requireSomeField, snapshot } from './org-common.js';
import { type Blocker, OrgNameTakenError, OrgUnitInUseError } from './org.errors.js';
import { type LegalEntityRecord, OrgRepository } from './org.repository.js';

@Injectable()
export class LegalEntitiesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: OrgRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }): Promise<Page<LegalEntityRecord>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visible = await this.scope.orgVisibility(tx, access);
      return toPage(await this.repo.listLegalEntities(tx, visible.legalEntityWhere(), page), page.limit, (row) => row);
    });
  }

  get(ctx: AuthContext, access: Access, id: string): Promise<LegalEntityRecord> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const entity = await this.load(tx, id);
      if (!(await this.scope.orgVisibility(tx, access)).seesLegalEntity(id)) {
        throw new OutOfScopeError();
      }
      return entity;
    });
  }

  create(ctx: AuthContext, access: Access, input: { name: string }, meta: RequestMeta): Promise<LegalEntityRecord> {
    this.scope.assertOrgWriteAtTenant(access, 'Creating a legal entity');
    const name = cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      if (await this.repo.legalEntityNameTaken(tx, name)) {
        throw new OrgNameTakenError('legal entity');
      }
      const entity = await this.repo.createLegalEntity(tx, { tenantId: ctx.tenantId, name });
      await auditOrgChange(tx, ctx, meta, { action: 'legal_entity.created', entityType: 'LegalEntity', entityId: entity.id, after: snapshot(entity) });
      return entity;
    });
  }

  update(ctx: AuthContext, access: Access, id: string, input: { name?: string }, meta: RequestMeta): Promise<LegalEntityRecord> {
    requireSomeField(input, ['name']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      this.scope.assertOrgWrite(access, { kind: 'LEGAL_ENTITY', id });
      const name = input.name === undefined ? undefined : cleanName(input.name);
      if (name !== undefined && (await this.repo.legalEntityNameTaken(tx, name, id))) {
        throw new OrgNameTakenError('legal entity');
      }
      const after = await this.repo.updateLegalEntity(tx, id, { name });
      await auditOrgChange(tx, ctx, meta, {
        action: 'legal_entity.updated',
        entityType: 'LegalEntity',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
      });
      return after;
    });
  }

  /** Deactivates (sets deletedAt). Refused while live sites or role assignments still point at it. */
  deactivate(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    this.scope.assertOrgWriteAtTenant(access, 'Deactivating a legal entity');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      await this.repo.lockForUpdate(tx, 'legal_entities', id);
      const blockers: Blocker[] = [
        { kind: 'sites', count: await this.repo.countSitesOf(tx, id) },
        { kind: 'role-assignments', count: await this.repo.countRoleAssignments(tx, 'LEGAL_ENTITY', id) },
      ];
      const remaining = blockers.filter((blocker) => blocker.count > 0);
      if (remaining.length > 0) {
        throw new OrgUnitInUseError('legal entity', remaining);
      }
      const at = this.clock.now();
      await this.repo.deactivate(tx, 'legal_entities', id, at);
      await auditOrgChange(tx, ctx, meta, {
        action: 'legal_entity.deactivated',
        entityType: 'LegalEntity',
        entityId: id,
        before: snapshot(before),
        after: { ...snapshot(before), deletedAt: at.toISOString() },
      });
    });
  }

  private async load(tx: TenantTransaction, id: string): Promise<LegalEntityRecord> {
    const entity = await this.repo.findLegalEntity(tx, id);
    if (!entity) {
      throw new NotFoundError('Legal entity');
    }
    return entity;
  }
}
