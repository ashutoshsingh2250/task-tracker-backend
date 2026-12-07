import { Injectable } from '@nestjs/common';
import { writeAudit } from '../audit/audit.repository.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { pageRequest, toKeyedPage } from '../common/pagination.js';
import { RequestValidationError } from '../common/problems.js';
import { type LeaveBalance } from '../generated/prisma/client.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { accrualCreditedDays } from './leave-rules.js';
import { LeaveRepository } from './leave.repository.js';

export interface BalanceView {
  userId: string;
  leaveTypeId: string;
  year: number;
  balanceDays: number;
  usedDays: number;
  availableDays: number;
  creditedDays: number;
  manualDays: number;
  leaveType: { code: string; name: string; active: boolean } | null;
}

export interface BalancePage {
  items: BalanceView[];
  nextCursor: string | null;
}

/**
 * Leave balances (PROJECT_SPEC.md Section 8.5). A balance is the credit for one user, type, and calendar
 * year: accrued days plus net manual adjustments (both split into columns), with the days used by approved
 * requests. Manual adjustments are the only way to change the credit outside the accrual sweep, and each is
 * written to audit_logs in the same transaction (docs/DECISIONS.md, "Leave choices").
 */
@Injectable()
export class LeaveBalanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeaveRepository,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  /** The user's own balances, newest year first (leave:read, self). */
  listMine(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }): Promise<BalancePage> {
    return this.listFor(ctx, access, query, ctx.userId);
  }

  /** A specific user's balances, reached with leave:read in scope, newest year first. */
  listFor(ctx: AuthContext, access: Access, query: { limit?: string; cursor?: string }, targetUserId: string): Promise<BalancePage> {
    const { limit, after } = pageRequest(query);
    let cursor: { year: number; id: string } | null = null;
    if (after) {
      const year = Number(after.name);
      if (!Number.isInteger(year)) {
        throw new RequestValidationError([{ field: 'cursor', messages: ['Use the nextCursor from the previous page.'] }]);
      }
      cursor = { year, id: after.id };
    }
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await this.scope.assertUser(tx, access, 'leave:read', targetUserId);
      const rows = await this.repo.listBalancesPage(tx, targetUserId, limit, cursor);
      const page = toKeyedPage(rows, limit, (row) => String(row.year), (row) => row);
      const items = await Promise.all(page.items.map((row) => this.balanceView(tx, row)));
      return { items, nextCursor: page.nextCursor };
    });
  }

  /**
   * A manual adjustment through the API: leave:approve at tenant scope, on a user the actor reaches with
   * leave:read (docs/DECISIONS.md, "Leave choices"). The note is never written to the audit log, only its length.
   */
  async adjustFor(ctx: AuthContext, access: Access, targetUserId: string, leaveTypeId: string, year: number, input: { days: number; note?: string }, meta: RequestMeta): Promise<BalanceView> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      this.scope.assertAtTenant(access, 'leave:approve', 'Adjusting a leave balance');
      await this.scope.assertUser(tx, access, 'leave:read', targetUserId);
      const after = await this.adjust(tx, ctx, targetUserId, leaveTypeId, year, input.days, input.note ?? '', meta);
      return this.balanceView(tx, after);
    });
  }

  /**
   * Applies a manual adjustment to a user's balance for a year, in the caller's transaction: the net credit
   * changes by the given days and the change is audited. The balance row is created on demand. Returns the
   * row as it now is.
   */
  async adjust(tx: TenantTransaction, ctx: AuthContext, targetUserId: string, leaveTypeId: string, year: number, days: number, note: string, meta: RequestMeta): Promise<LeaveBalance> {
    const type = await this.repo.findType(tx, leaveTypeId);
    if (!type) {
      throw new NotFoundError('Leave type');
    }
    // Serialize this user + type + year so two adjustments or an accrual sweep cannot race the sum.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'leave-balance:' + targetUserId + ':' + leaveTypeId + ':' + year}, 0))`;
    const before = await this.upsertZero(tx, ctx.tenantId, targetUserId, leaveTypeId, year);
    const newManual = Number(before.manualDays) + days;
    const balance = Number(before.creditedDays) + newManual;
    const after = await this.repo.updateBalance(tx, before.id, { manualDays: newManual, balanceDays: balance });
    await writeAudit(tx, {
      tenantId: ctx.tenantId,
      actorType: 'USER',
      actorId: ctx.userId,
      action: 'leave_balance.adjusted',
      entityType: 'LeaveBalance',
      entityId: after.id,
      before: balanceSnapshot(before),
      after: { ...balanceSnapshot(after), adjustedDays: days, noteLength: note ? note.length : 0 },
      meta,
    });
    return after;
  }

  /** Records the days a request consumed for its start year, growing usedDays without changing the credit. */
  async addUsedDays(tx: TenantTransaction, tenantId: string, userId: string, leaveTypeId: string, startYear: number, days: number): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'leave-balance:' + userId + ':' + leaveTypeId + ':' + startYear}, 0))`;
    const row = await this.upsertZero(tx, tenantId, userId, leaveTypeId, startYear);
    const used = Number(row.usedDays) + days;
    await this.repo.updateBalance(tx, row.id, { usedDays: used });
  }

  /** Removes the consumed days on a cancel or reject, never below zero. */
  async removeUsedDays(tx: TenantTransaction, tenantId: string, userId: string, leaveTypeId: string, startYear: number, days: number): Promise<void> {
    const row = await this.repo.findBalance(tx, userId, leaveTypeId, startYear);
    if (!row) {
      return;
    }
    const used = Math.max(0, Number(row.usedDays) - days);
    await this.repo.updateBalance(tx, row.id, { usedDays: used });
  }

  /**
   * The idempotent accrual credit for a user + type + year: computes the accrued days through the current
   * date and sets creditedDays (leaving any manual part alone). Returns how many balance rows changed.
   */
  async accrue(tx: TenantTransaction, tenantId: string, userId: string, typeId: string, year: number, asOf: string, typeAccrual: 'MONTHLY' | 'YEARLY' | 'ON_JOIN', accrualDays: number, joinDate: string): Promise<void> {
    const credit = accrualCreditedDays({ accrual: typeAccrual, accrualDays, joinDate, asOfDate: asOf, year });
    const row = await this.upsertZero(tx, tenantId, userId, typeId, year);
    if (Number(row.creditedDays) === credit) {
      return;
    }
    const manual = Number(row.balanceDays) - Number(row.creditedDays);
    await this.repo.updateBalance(tx, row.id, { creditedDays: credit, balanceDays: credit + manual });
  }

  private async upsertZero(tx: TenantTransaction, tenantId: string, userId: string, leaveTypeId: string, year: number): Promise<LeaveBalance> {
    const existing = await this.repo.findBalance(tx, userId, leaveTypeId, year);
    if (existing) {
      return existing;
    }
    const created = await tx.leaveBalance.create({
      data: { tenantId, userId, leaveTypeId, year, balanceDays: 0, usedDays: 0, creditedDays: 0, manualDays: 0 },
    });
    return created;
  }

  private async balanceView(tx: TenantTransaction, row: LeaveBalance): Promise<BalanceView> {
    const type = await this.repo.findType(tx, row.leaveTypeId);
    return {
      userId: row.userId,
      leaveTypeId: row.leaveTypeId,
      year: row.year,
      balanceDays: Number(row.balanceDays),
      usedDays: Number(row.usedDays),
      availableDays: Number(row.balanceDays) - Number(row.usedDays),
      creditedDays: Number(row.creditedDays),
      manualDays: Number(row.manualDays),
      leaveType: type ? { code: type.code, name: type.name, active: type.active } : null,
    };
  }
}

function balanceSnapshot(row: LeaveBalance) {
  return {
    userId: row.userId,
    leaveTypeId: row.leaveTypeId,
    year: row.year,
    balanceDays: Number(row.balanceDays),
    usedDays: Number(row.usedDays),
    creditedDays: Number(row.creditedDays),
    manualDays: Number(row.manualDays),
  };
}
