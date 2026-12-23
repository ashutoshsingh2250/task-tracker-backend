import { encodeCursor, pageRequest, type PageQueryDto } from '../common/pagination.js';
import { Injectable } from '@nestjs/common';
import type { AuthContext } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { addDays, localDate } from '../common/timezone.js';
import type { DayPart } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { ScopeService } from '../rbac/scope.service.js';
import { LeaveRepository } from './leave.repository.js';

export const CALENDAR_WINDOW_DAYS = 31;

export interface TeamCalendarView {
  nextCursor: string | null;
  from: string;
  to: string;
  users: { userId: string; leaves: { id: string; startDate: string; endDate: string; startDayPart: DayPart; endDayPart: DayPart }[] }[];
}

/**
 * The team leave calendar (PROJECT_SPEC.md Section 8.5). For every user the actor reaches with leave:read,
 * the approved leave dates and half-day parts inside a window centered on today. It never shows the leave
 * type or the reason: those are visible on a single request to its owner, to the approvers who decided it,
 * and to HR (docs/DECISIONS.md, "Leave choices").
 */
@Injectable()
export class LeaveCalendarService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeaveRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  team(ctx: AuthContext, access: Access, query: PageQueryDto & { from?: string; to?: string }): Promise<TeamCalendarView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const timezone = await this.repo.tenantTimezone(tx, ctx.tenantId);
      const today = localDate(this.clock.now(), timezone);
      const from = query.from ?? addDays(today, -CALENDAR_WINDOW_DAYS);
      const to = query.to ?? addDays(today, CALENDAR_WINDOW_DAYS);
      const users = await this.scope.userWhere(tx, access, 'leave:read');
      const { after, limit } = pageRequest(query);
      const people = await this.repo.calendarPeople(tx, users, from, to, after?.id, limit + 1);
      const ids = people.slice(0, limit).map((person) => person.id);
      const nextCursor = people.length > limit ? encodeCursor({ name: '', id: ids[limit - 1] }) : null;
      const rows = await this.repo.teamLeaveRequests(tx, { AND: [users, { id: { in: ids } }] }, from, to);
      const byUser = new Map<string, TeamCalendarView['users'][number]['leaves']>();
      for (const row of rows) {
        const list = byUser.get(row.userId) ?? [];
        list.push(row);
        byUser.set(row.userId, list);
      }
      const grouped = [...byUser.entries()].map(([userId, leaves]) => ({ userId, leaves }));
      grouped.sort((a, b) => (a.userId < b.userId ? -1 : 1));
      return { from, to, users: grouped, nextCursor };
    });
  }
}
