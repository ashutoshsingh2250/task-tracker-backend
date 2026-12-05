import { Inject, Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Prisma } from '../generated/prisma/client.js';
import { requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange } from './attendance-common.js';
import {
  type AttendancePolicy,
  type AttendancePolicyKey,
  type AttendancePolicyOverrides,
  applyPolicyChange,
  defaultAttendancePolicy,
  parsePolicyOverrides,
  POLICY_KEYS,
  resolveAttendancePolicy,
  tenantPolicyOverrides,
} from './attendance-policy.js';
import { AttendanceRepository, type SiteRow } from './attendance.repository.js';

export type PolicyChange = { [K in AttendancePolicyKey]?: AttendancePolicy[K] | null };

export interface TenantPolicyView {
  defaults: AttendancePolicy;
  overrides: AttendancePolicyOverrides;
  effective: AttendancePolicy;
}

export interface SitePolicyView {
  siteId: string;
  tenant: AttendancePolicy;
  overrides: AttendancePolicyOverrides;
  effective: AttendancePolicy;
}

@Injectable()
export class AttendancePolicyService {
  private readonly defaults: AttendancePolicy;

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceRepository,
    private readonly scope: ScopeService,
    @Inject(ENV) env: Env,
  ) {
    this.defaults = defaultAttendancePolicy(env);
  }

  getTenantPolicy(ctx: AuthContext): Promise<TenantPolicyView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const { settings } = await this.repo.tenantSettings(tx, ctx.tenantId);
      return this.tenantView(tenantPolicyOverrides(settings));
    });
  }

  /** Needs settings:write at tenant scope. A null value removes the tenant's override. */
  updateTenantPolicy(ctx: AuthContext, access: Access, change: PolicyChange, meta: RequestMeta): Promise<TenantPolicyView> {
    this.scope.assertAtTenant(access, 'settings:write', 'Changing the attendance policy');
    requireSomeField(change, POLICY_KEYS);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const settings = asObject(await this.repo.lockTenantSettings(tx, ctx.tenantId));
      const before = tenantPolicyOverrides(settings);
      const after = applyPolicyChange(before, change);
      await this.repo.updateTenantSettings(tx, ctx.tenantId, { ...settings, attendance: after });
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'attendance_policy.updated',
        entityType: 'Tenant',
        entityId: ctx.tenantId,
        before: { overrides: before as Prisma.InputJsonObject },
        after: { overrides: after as Prisma.InputJsonObject },
      });
      return this.tenantView(after);
    });
  }

  getSitePolicy(ctx: AuthContext, access: Access, siteId: string): Promise<SitePolicyView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const site = await this.repo.findSite(tx, siteId);
      if (!site) {
        throw new NotFoundError('Site');
      }
      if (!(await this.scope.orgVisibility(tx, access)).seesSite(site)) {
        throw new OutOfScopeError();
      }
      return this.siteView(await this.tenantOverrides(tx, ctx.tenantId), site.id, siteOverrides(site));
    });
  }

  /** Needs attendance:configure covering the site. A null value removes the site's override. */
  updateSitePolicy(ctx: AuthContext, access: Access, siteId: string, change: PolicyChange, meta: RequestMeta): Promise<SitePolicyView> {
    requireSomeField(change, POLICY_KEYS);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const site = await this.repo.findSite(tx, siteId, 'update');
      if (!site) {
        throw new NotFoundError('Site');
      }
      this.scope.assertUnitWrite(
        access,
        'attendance:configure',
        { kind: 'SITE', id: site.id, legalEntityId: site.legalEntityId },
        'You can only configure attendance at sites in your scope.',
      );
      const before = siteOverrides(site);
      const after = applyPolicyChange(before, change);
      const { outsideFencePolicy, ...rest } = after;
      await this.repo.updateSitePolicy(tx, site.id, {
        outsideFencePolicy: outsideFencePolicy ?? null,
        attendancePolicy: Object.keys(rest).length > 0 ? (rest) : null,
      });
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'site.attendance_policy_updated',
        entityType: 'Site',
        entityId: site.id,
        before: { overrides: before as Prisma.InputJsonObject },
        after: { overrides: after as Prisma.InputJsonObject },
      });
      return this.siteView(await this.tenantOverrides(tx, ctx.tenantId), site.id, after);
    });
  }

  /** The policy that applies to punches at a site. Call inside the caller's tenant transaction. */
  async effectivePolicyForSite(tx: TenantTransaction, tenantId: string, site: SiteRow): Promise<AttendancePolicy> {
    return resolveAttendancePolicy(this.defaults, await this.tenantOverrides(tx, tenantId), siteOverrides(site));
  }

  /** The policy for punches by a user with no site: the defaults and the tenant's overrides. */
  async effectivePolicyForTenant(tx: TenantTransaction, tenantId: string): Promise<AttendancePolicy> {
    return resolveAttendancePolicy(this.defaults, await this.tenantOverrides(tx, tenantId));
  }

  private async tenantOverrides(tx: TenantTransaction, tenantId: string): Promise<AttendancePolicyOverrides> {
    return tenantPolicyOverrides((await this.repo.tenantSettings(tx, tenantId)).settings);
  }

  private tenantView(overrides: AttendancePolicyOverrides): TenantPolicyView {
    return { defaults: this.defaults, overrides, effective: resolveAttendancePolicy(this.defaults, overrides) };
  }

  private siteView(tenant: AttendancePolicyOverrides, siteId: string, overrides: AttendancePolicyOverrides): SitePolicyView {
    const tenantPolicy = resolveAttendancePolicy(this.defaults, tenant);
    return { siteId, tenant: tenantPolicy, overrides, effective: resolveAttendancePolicy(this.defaults, tenant, overrides) };
  }
}

/** The site's overrides: the outside-fence policy column plus the other keys from the JSON column. */
export function siteOverrides(site: Pick<SiteRow, 'outsideFencePolicy' | 'attendancePolicy'>): AttendancePolicyOverrides {
  const rest = parsePolicyOverrides(site.attendancePolicy);
  delete rest.outsideFencePolicy;
  return site.outsideFencePolicy ? { outsideFencePolicy: site.outsideFencePolicy, ...rest } : rest;
}

function asObject(value: Prisma.JsonValue): Prisma.InputJsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value) : {};
}
