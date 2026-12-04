import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { type Page, pageRequest, toPage } from '../common/pagination.js';
import { cleanName, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange, auditSnapshot } from './attendance-common.js';
import { AttendancePolicyService } from './attendance-policy.service.js';
import { GEOFENCE_RADIUS, MAX_ACTIVE_GEOFENCES_PER_SITE } from './attendance.dto.js';
import { GeofenceInactiveError, GeofenceLimitError, LastGeofenceError } from './attendance.errors.js';
import { AttendanceRepository, type GeofenceRecord, type SiteRow } from './attendance.repository.js';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface GeofenceInput {
  name?: string;
  center?: GeoPoint;
  radiusM?: number;
}

export interface GeofenceView {
  id: string;
  siteId: string;
  name: string;
  center: GeoPoint;
  radiusM: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const SCOPE_MESSAGE = 'You can only change geofences at sites in your scope.';

@Injectable()
export class GeofencesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceRepository,
    private readonly scope: ScopeService,
    private readonly policies: AttendancePolicyService,
  ) {}

  list(ctx: AuthContext, access: Access, siteId: string, query: { limit?: string; cursor?: string; active?: string }): Promise<Page<GeofenceView>> {
    const page = pageRequest(query);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.visibleSite(tx, access, siteId);
      const active = query.active === undefined ? undefined : query.active === 'true';
      return toPage(await this.repo.listGeofences(tx, siteId, active, page), page.limit, geofenceView);
    });
  }

  get(ctx: AuthContext, access: Access, siteId: string, geofenceId: string): Promise<GeofenceView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.visibleSite(tx, access, siteId);
      return geofenceView(await this.load(tx, siteId, geofenceId));
    });
  }

  /** Needs geofences:write covering the site. At most MAX_ACTIVE_GEOFENCES_PER_SITE active per site. */
  create(
    ctx: AuthContext,
    access: Access,
    siteId: string,
    input: { name: string; center: GeoPoint; radiusM?: number },
    meta: RequestMeta,
  ): Promise<GeofenceView> {
    const name = cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const site = await this.writableSite(tx, access, siteId);
      if ((await this.repo.countActiveGeofences(tx, site.id)) >= MAX_ACTIVE_GEOFENCES_PER_SITE) {
        throw new GeofenceLimitError(MAX_ACTIVE_GEOFENCES_PER_SITE);
      }
      const fence = geofenceView(
        await this.repo.createGeofence(tx, {
          tenantId: ctx.tenantId,
          siteId: site.id,
          name,
          centerLat: roundCoordinate(input.center.lat),
          centerLng: roundCoordinate(input.center.lng),
          radiusM: input.radiusM ?? GEOFENCE_RADIUS.default,
        }),
      );
      await auditAttendanceChange(tx, ctx, meta, { action: 'geofence.created', entityType: 'Geofence', entityId: fence.id, after: auditSnapshot(fence) });
      return fence;
    });
  }

  update(ctx: AuthContext, access: Access, siteId: string, geofenceId: string, input: GeofenceInput, meta: RequestMeta): Promise<GeofenceView> {
    requireSomeField(input, ['name', 'center', 'radiusM']);
    const name = input.name === undefined ? undefined : cleanName(input.name);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      await this.writableSite(tx, access, siteId);
      const before = geofenceView(await this.load(tx, siteId, geofenceId));
      if (!before.active) {
        throw new GeofenceInactiveError();
      }
      const after = geofenceView(
        await this.repo.updateGeofence(tx, geofenceId, {
          name,
          centerLat: input.center ? roundCoordinate(input.center.lat) : undefined,
          centerLng: input.center ? roundCoordinate(input.center.lng) : undefined,
          radiusM: input.radiusM,
        }),
      );
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'geofence.updated',
        entityType: 'Geofence',
        entityId: geofenceId,
        before: auditSnapshot(before),
        after: auditSnapshot(after),
      });
      return after;
    });
  }

  /**
   * Deactivates; geofences are never deleted, because punches point at them. Refused for the site's last
   * active geofence while the site's effective outside-fence policy is BLOCK.
   */
  deactivate(ctx: AuthContext, access: Access, siteId: string, geofenceId: string, meta: RequestMeta): Promise<void> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const site = await this.writableSite(tx, access, siteId);
      const before = geofenceView(await this.load(tx, siteId, geofenceId));
      if (!before.active) {
        throw new GeofenceInactiveError();
      }
      const policy = await this.policies.effectivePolicyForSite(tx, ctx.tenantId, site);
      if (policy.outsideFencePolicy === 'BLOCK' && (await this.repo.countActiveGeofences(tx, site.id)) <= 1) {
        throw new LastGeofenceError();
      }
      const after = geofenceView(await this.repo.updateGeofence(tx, geofenceId, { active: false }));
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'geofence.deactivated',
        entityType: 'Geofence',
        entityId: geofenceId,
        before: auditSnapshot(before),
        after: auditSnapshot(after),
      });
    });
  }

  private async visibleSite(tx: TenantTransaction, access: Access, siteId: string): Promise<SiteRow> {
    const site = await this.repo.findSite(tx, siteId);
    if (!site) {
      throw new NotFoundError('Site');
    }
    if (!(await this.scope.orgVisibility(tx, access)).seesSite(site)) {
      throw new OutOfScopeError();
    }
    return site;
  }

  /** The live site, read FOR SHARE so it cannot be deactivated while its geofences change. */
  private async writableSite(tx: TenantTransaction, access: Access, siteId: string): Promise<SiteRow> {
    const site = await this.repo.findSite(tx, siteId);
    if (!site) {
      throw new NotFoundError('Site');
    }
    this.scope.assertUnitWrite(access, 'geofences:write', { kind: 'SITE', id: site.id, legalEntityId: site.legalEntityId }, SCOPE_MESSAGE);
    return site;
  }

  private async load(tx: TenantTransaction, siteId: string, geofenceId: string): Promise<GeofenceRecord> {
    const fence = await this.repo.findGeofence(tx, siteId, geofenceId);
    if (!fence) {
      throw new NotFoundError('Geofence');
    }
    return fence;
  }
}

/** Six decimal places, the column's precision (about 11 cm). */
function roundCoordinate(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function geofenceView(fence: GeofenceRecord): GeofenceView {
  return {
    id: fence.id,
    siteId: fence.siteId,
    name: fence.name,
    center: { lat: fence.centerLat.toNumber(), lng: fence.centerLng.toNumber() },
    radiusM: fence.radiusM,
    active: fence.active,
    createdAt: fence.createdAt,
    updatedAt: fence.updatedAt,
  };
}
