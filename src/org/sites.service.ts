import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { localDate } from '../common/timezone.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditOrgChange, cleanName, invalidField, requireSomeField, snapshot } from './org-common.js';
import { type Blocker, OrgNameTakenError, OrgUnitInUseError, SiteTimezoneLockedError } from './org.errors.js';
import { OrgRepository, type SiteRecord } from './org.repository.js';

export interface SiteInput {
  name?: string;
  timezone?: string;
  address?: string | null;
  legalEntityId?: string | null;
}

@Injectable()
export class SitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: OrgRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  list(
    ctx: AuthContext,
    access: Access,
    query: { limit?: string; cursor?: string; legalEntityId?: string },
  ): Promise<Page<SiteRecord>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visible = await this.scope.orgVisibility(tx, access);
      const filter = query.legalEntityId ? { legalEntityId: query.legalEntityId } : {};
      return toPage(await this.repo.listSites(tx, { AND: [visible.siteWhere(), filter] }, page), page.limit, (row) => row);
    });
  }

  get(ctx: AuthContext, access: Access, id: string): Promise<SiteRecord> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const site = await this.load(tx, id);
      if (!(await this.scope.orgVisibility(tx, access)).seesSite(site)) {
        throw new OutOfScopeError();
      }
      return site;
    });
  }

  create(
    ctx: AuthContext,
    access: Access,
    input: SiteInput & { name: string; timezone: string },
    meta: RequestMeta,
  ): Promise<SiteRecord> {
    this.scope.assertOrgWriteAtTenant(access, 'Creating a site');
    const name = cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const legalEntityId = input.legalEntityId ?? null;
      await this.assertLegalEntity(tx, legalEntityId);
      if (await this.repo.siteNameTaken(tx, legalEntityId, name)) {
        throw new OrgNameTakenError('site');
      }
      const site = await this.repo.createSite(tx, {
        tenantId: ctx.tenantId,
        name,
        timezone: input.timezone,
        address: input.address?.trim() || null,
        legalEntityId,
      });
      await auditOrgChange(tx, ctx, meta, { action: 'site.created', entityType: 'Site', entityId: site.id, after: snapshot(site) });
      return site;
    });
  }

  update(ctx: AuthContext, access: Access, id: string, input: SiteInput, meta: RequestMeta): Promise<SiteRecord> {
    requireSomeField(input, ['name', 'timezone', 'address', 'legalEntityId']);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      this.scope.assertOrgWrite(access, { kind: 'SITE', id, legalEntityId: before.legalEntityId });
      const moving = input.legalEntityId !== undefined && input.legalEntityId !== before.legalEntityId;
      if (moving) {
        this.scope.assertOrgWriteAtTenant(access, 'Moving a site to another legal entity');
        await this.assertLegalEntity(tx, input.legalEntityId ?? null);
      }
      if (input.timezone !== undefined && input.timezone !== before.timezone) {
        await this.repo.lockForUpdate(tx, 'sites', id);
        if (await this.repo.sitePunchExists(tx, id)) {
          throw new SiteTimezoneLockedError();
        }
      }
      const name = input.name === undefined ? undefined : cleanName(input.name);
      const legalEntityId = input.legalEntityId === undefined ? before.legalEntityId : input.legalEntityId;
      if ((name !== undefined || moving) && (await this.repo.siteNameTaken(tx, legalEntityId, name ?? before.name, id))) {
        throw new OrgNameTakenError('site');
      }
      const after = await this.repo.updateSite(tx, id, {
        name,
        timezone: input.timezone,
        address: input.address === undefined ? undefined : input.address?.trim() || null,
        legalEntityId: moving ? legalEntityId : undefined,
      });
      await auditOrgChange(tx, ctx, meta, {
        action: 'site.updated',
        entityType: 'Site',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
      });
      return after;
    });
  }

  /**
   * Deactivates (sets deletedAt). Refused while active or invited users, active geofences, upcoming holidays,
   * or role assignments still point at the site.
   */
  deactivate(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    this.scope.assertOrgWriteAtTenant(access, 'Deactivating a site');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockOrgStructure(tx, ctx.tenantId);
      const before = await this.load(tx, id);
      await this.repo.lockForUpdate(tx, 'sites', id);
      const now = this.clock.now();
      const blockers: Blocker[] = [
        { kind: 'active-users', count: await this.repo.countActiveUsers(tx, { siteId: id }) },
        { kind: 'geofences', count: await this.repo.countActiveGeofences(tx, id) },
        { kind: 'holidays', count: await this.repo.countHolidaysFrom(tx, id, localDate(now, before.timezone)) },
        { kind: 'role-assignments', count: await this.repo.countRoleAssignments(tx, 'SITE', id) },
      ];
      const remaining = blockers.filter((blocker) => blocker.count > 0);
      if (remaining.length > 0) {
        throw new OrgUnitInUseError('site', remaining);
      }
      await this.repo.deactivate(tx, 'sites', id, now);
      await auditOrgChange(tx, ctx, meta, {
        action: 'site.deactivated',
        entityType: 'Site',
        entityId: id,
        before: snapshot(before),
        after: { ...snapshot(before), deletedAt: now.toISOString() },
      });
    });
  }

  private async load(tx: TenantTransaction, id: string): Promise<SiteRecord> {
    const site = await this.repo.findSite(tx, id);
    if (!site) {
      throw new NotFoundError('Site');
    }
    return site;
  }

  private async assertLegalEntity(tx: TenantTransaction, legalEntityId: string | null): Promise<void> {
    if (legalEntityId !== null && !(await this.repo.findLegalEntity(tx, legalEntityId))) {
      throw invalidField('legalEntityId', 'The legal entity does not exist.');
    }
  }
}
