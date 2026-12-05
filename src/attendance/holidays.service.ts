import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { type Page, pageRequest, toKeyedPage } from '../common/pagination.js';
import type { Prisma } from '../generated/prisma/client.js';
import { cleanName, invalidField, requireSomeField } from '../org/org-common.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError, OutOfScopeError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { auditAttendanceChange, auditSnapshot } from './attendance-common.js';
import { fromDateColumn, isCalendarDate, toDateColumn } from './attendance-rules.js';
import { HolidayExistsError } from './attendance.errors.js';
import { AttendanceRepository, type HolidayRecord } from './attendance.repository.js';
import { RecomputeRequests } from './recompute-requests.service.js';

export interface HolidayView {
  id: string;
  siteId: string | null;
  name: string;
  date: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface HolidayListQuery {
  limit?: string;
  cursor?: string;
  siteId?: string;
  siteOnly?: string;
  from?: string;
  to?: string;
}

const SITE_SCOPE_MESSAGE = 'You can only change holidays at sites in your scope.';

/**
 * Tenant-wide holidays (siteId null) and site holidays, one per scope and date. Reading needs org:read: a
 * reader sees every tenant-wide holiday and those of the sites they can see. Changing a tenant-wide holiday
 * needs attendance:configure at tenant scope; a site holiday needs attendance:configure covering the site.
 */
@Injectable()
export class HolidaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceRepository,
    private readonly scope: ScopeService,
    private readonly recompute: RecomputeRequests,
  ) {}

  list(ctx: AuthContext, access: Access, query: HolidayListQuery): Promise<Page<HolidayView>> {
    const page = pageRequest(query);
    if (page.after && !isCalendarDate(page.after.name)) {
      throw invalidField('cursor', 'Use the nextCursor from the previous page.');
    }
    if (query.from && query.to && query.to < query.from) {
      throw invalidField('to', 'Must be on or after from.');
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const visibility = await this.scope.orgVisibility(tx, access);
      const filters: Prisma.HolidayWhereInput[] = [];
      if (!visibility.all) {
        filters.push({ OR: [{ siteId: null }, { siteId: { in: await this.repo.siteIdsWhere(tx, visibility.siteWhere()) } }] });
      }
      if (query.siteId) {
        filters.push(query.siteOnly === 'true' ? { siteId: query.siteId } : { OR: [{ siteId: null }, { siteId: query.siteId }] });
      }
      if (query.from) {
        filters.push({ date: { gte: toDateColumn(query.from) } });
      }
      if (query.to) {
        filters.push({ date: { lte: toDateColumn(query.to) } });
      }
      const rows = await this.repo.listHolidays(tx, { AND: filters }, page);
      return toKeyedPage(rows, page.limit, (row) => fromDateColumn(row.date), holidayView);
    });
  }

  get(ctx: AuthContext, access: Access, id: string): Promise<HolidayView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const holiday = await this.load(tx, id);
      if (holiday.siteId) {
        const site = await this.repo.siteUnit(tx, holiday.siteId);
        if (!site || !(await this.scope.orgVisibility(tx, access)).seesSite(site)) {
          throw new OutOfScopeError();
        }
      }
      return holidayView(holiday);
    });
  }

  create(ctx: AuthContext, access: Access, input: { name: string; date: string; siteId?: string | null }, meta: RequestMeta): Promise<HolidayView> {
    const name = cleanName(input.name);
    const siteId = input.siteId ?? null;
    if (siteId === null) {
      this.scope.assertAtTenant(access, 'attendance:configure', 'Adding a tenant-wide holiday');
    }
    return this.withRecompute(ctx.tenantId, async (tx, requests) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      if (siteId !== null) {
        // FOR SHARE: the site's deactivation guard counts upcoming holidays, so it waits for this one.
        const site = await this.repo.findSite(tx, siteId);
        if (!site) {
          throw invalidField('siteId', 'Choose an active site.');
        }
        this.scope.assertUnitWrite(access, 'attendance:configure', { kind: 'SITE', id: site.id, legalEntityId: site.legalEntityId }, SITE_SCOPE_MESSAGE);
      }
      const date = toDateColumn(input.date);
      if (await this.repo.holidayExists(tx, siteId, date)) {
        throw new HolidayExistsError();
      }
      const holiday = holidayView(await this.repo.createHoliday(tx, { tenantId: ctx.tenantId, siteId, name, date }));
      await auditAttendanceChange(tx, ctx, meta, { action: 'holiday.created', entityType: 'Holiday', entityId: holiday.id, after: auditSnapshot(holiday) });
      await requests(siteId, holiday.date, 'holiday.created');
      return holiday;
    });
  }

  /** The name and date can change. A holiday keeps its scope; to move it, delete it and add it again. */
  update(ctx: AuthContext, access: Access, id: string, input: { name?: string; date?: string }, meta: RequestMeta): Promise<HolidayView> {
    requireSomeField(input, ['name', 'date']);
    const name = input.name === undefined ? undefined : cleanName(input.name);
    return this.withRecompute(ctx.tenantId, async (tx, requests) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const before = await this.loadWritable(tx, access, id);
      const date = input.date === undefined ? undefined : toDateColumn(input.date);
      if (date && (await this.repo.holidayExists(tx, before.siteId, date, id))) {
        throw new HolidayExistsError();
      }
      const after = holidayView(await this.repo.updateHoliday(tx, id, { name, date }));
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'holiday.updated',
        entityType: 'Holiday',
        entityId: id,
        before: auditSnapshot(holidayView(before)),
        after: auditSnapshot(after),
      });
      const previous = fromDateColumn(before.date);
      if (previous !== after.date) {
        await requests(before.siteId, previous, 'holiday.updated');
        await requests(before.siteId, after.date, 'holiday.updated');
      }
      return after;
    });
  }

  /** Deletes the row. Holidays have no dependants; the audit row keeps what it was. */
  async remove(ctx: AuthContext, access: Access, id: string, meta: RequestMeta): Promise<void> {
    await this.withRecompute(ctx.tenantId, async (tx, requests) => {
      await this.repo.lockConfig(tx, ctx.tenantId);
      const before = await this.loadWritable(tx, access, id);
      await this.repo.deleteHoliday(tx, id);
      await auditAttendanceChange(tx, ctx, meta, {
        action: 'holiday.deleted',
        entityType: 'Holiday',
        entityId: id,
        before: auditSnapshot(holidayView(before)),
      });
      await requests(before.siteId, fromDateColumn(before.date), 'holiday.deleted');
    });
  }

  /**
   * Runs the change in a tenant transaction that also stores a recompute request for each affected date
   * (the site's users, or the tenant's for a tenant-wide holiday), then nudges the worker after the commit.
   */
  private async withRecompute<T>(
    tenantId: string,
    run: (tx: TenantTransaction, requests: (siteId: string | null, date: string, reason: string) => Promise<void>) => Promise<T>,
  ): Promise<T> {
    let requested = false;
    const result = await this.prisma.withTenant(tenantId, (tx) =>
      run(tx, async (siteId, date, reason) => {
        requested = (await this.recompute.recomputeSite(tx, tenantId, siteId, date, date, reason)) || requested;
      }),
    );
    if (requested) {
      await this.recompute.nudge(tenantId);
    }
    return result;
  }

  private async load(tx: TenantTransaction, id: string): Promise<HolidayRecord> {
    const holiday = await this.repo.findHoliday(tx, id);
    if (!holiday) {
      throw new NotFoundError('Holiday');
    }
    return holiday;
  }

  private async loadWritable(tx: TenantTransaction, access: Access, id: string): Promise<HolidayRecord> {
    const holiday = await this.load(tx, id);
    if (holiday.siteId === null) {
      this.scope.assertAtTenant(access, 'attendance:configure', 'Changing a tenant-wide holiday');
    } else {
      const site = (await this.repo.siteUnit(tx, holiday.siteId))!;
      this.scope.assertUnitWrite(access, 'attendance:configure', { kind: 'SITE', id: site.id, legalEntityId: site.legalEntityId }, SITE_SCOPE_MESSAGE);
    }
    return holiday;
  }
}

function holidayView(holiday: HolidayRecord): HolidayView {
  return {
    id: holiday.id,
    siteId: holiday.siteId,
    name: holiday.name,
    date: fromDateColumn(holiday.date),
    createdAt: holiday.createdAt,
    updatedAt: holiday.updatedAt,
  };
}
