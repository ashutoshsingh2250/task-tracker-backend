import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { writeAudit } from '../audit/audit.repository.js';
import { afterNameCursor, type Page, pageRequest, toPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { cleanLocale, cleanPersonName, cleanPhone, cleanTimezone, FieldCollector } from './user-fields.js';
import { changedFields, userSnapshot } from './user-views.js';
import { uniqueViolation } from './user-writer.js';
import type { DirectoryQueryDto, MyContextResponse, MyProfileResponse, UpdateMeDto } from './users.dto.js';
import { UserFieldTakenError } from './users.errors.js';
import { UsersRepository } from './users.repository.js';

const SELF_FIELDS = ['name', 'phone', 'locale', 'timezone'] as const;

/** What every signed-in user can do for themselves (@AnyAuthenticated): no permission, own account only. */
@Injectable()
export class SelfServiceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: UsersRepository,
  ) {}

  /** For the Today screen: the caller's live site with its timezone and active geofences, team, and manager. */
  context(ctx: AuthContext): Promise<MyContextResponse> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const me = await this.repo.selfContext(tx, ctx.userId);
      if (!me) {
        throw new NotFoundError('User');
      }
      const site = me.site && !me.site.deletedAt ? me.site : null;
      return {
        site: site ? { id: site.id, name: site.name, address: site.address, timezone: site.timezone } : null,
        team: me.team && !me.team.deletedAt ? { id: me.team.id, name: me.team.name } : null,
        managerName: me.manager?.name ?? null,
        geofences: (site?.geofences ?? []).map((fence) => ({
          id: fence.id,
          name: fence.name,
          center: { lat: fence.centerLat.toNumber(), lng: fence.centerLng.toNumber() },
          radiusM: fence.radiusM,
        })),
      };
    });
  }

  /** Name, phone, locale, and timezone only. The DTO rejects every other field. */
  async updateMe(ctx: AuthContext, input: UpdateMeDto, meta: RequestMeta): Promise<MyProfileResponse> {
    if (SELF_FIELDS.every((field) => input[field] === undefined)) {
      throw new RequestValidationError([{ field: 'name', messages: [`Send at least one of: ${SELF_FIELDS.join(', ')}.`] }]);
    }
    const fields = new FieldCollector();
    const changes: { name?: string; phone?: string | null; locale?: string; timezone?: string | null } = {};
    if (input.name !== undefined) changes.name = fields.take('name', cleanPersonName(input.name));
    if (input.phone !== undefined) changes.phone = fields.take('phone', cleanPhone(input.phone));
    if (input.locale !== undefined) changes.locale = fields.take('locale', cleanLocale(input.locale));
    if (input.timezone !== undefined) changes.timezone = fields.take('timezone', cleanTimezone(input.timezone));
    fields.throwIfAny();

    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const current = await this.repo.findUser(tx, ctx.userId);
      if (!current) {
        throw new NotFoundError('User');
      }
      const next = { ...current, ...changes };
      const changed = changedFields(current, next);
      if (changed.includes('phone') && next.phone) {
        const taken = await this.repo.takenIdentifiers(tx, { emails: [], employeeCodes: [], phones: [next.phone] }, ctx.userId);
        if (taken.phones.size > 0) {
          throw new UserFieldTakenError('phone');
        }
      }
      let updated = current;
      if (changed.length > 0) {
        try {
          updated = await this.repo.updateUser(tx, ctx.userId, changes);
        } catch (error) {
          throw uniqueViolation(error) ?? error;
        }
        await writeAudit(tx, {
          tenantId: ctx.tenantId,
          actorType: 'USER',
          actorId: ctx.userId,
          action: 'user.self_updated',
          entityType: 'User',
          entityId: ctx.userId,
          before: userSnapshot(current),
          after: { ...userSnapshot(updated), changed },
          meta,
        });
      }
      return {
        id: updated.id,
        name: updated.name,
        email: updated.email,
        phone: updated.phone,
        locale: updated.locale,
        timezone: updated.timezone,
      };
    });
  }

  /** Active people in the caller's tenant, for pickers and mentions: id and display name only. */
  directory(ctx: AuthContext, query: DirectoryQueryDto): Promise<Page<{ id: string; name: string }>> {
    const page = pageRequest(query);
    const q = query.q?.trim();
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const rows = await this.repo.directory(
        tx,
        { AND: [afterNameCursor(page.after), q ? { name: { contains: q, mode: 'insensitive' } } : {}] },
        page.limit + 1,
      );
      return toPage(rows, page.limit, (row) => ({ id: row.id, name: row.name }));
    });
  }
}
