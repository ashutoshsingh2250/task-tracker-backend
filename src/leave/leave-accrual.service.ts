import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { localDate } from '../common/timezone.js';
import { PrismaService, type TenantTransaction } from '../prisma/prisma.service.js';
import { LeaveBalanceService } from './leave-balance.service.js';
import { joinDateOf, type ActivePeriod } from './leave-rules.js';
import { type LeaveTypeRecord, LeaveRepository } from './leave.repository.js';

/** Users per accrual transaction, so a large tenant does not hold one long transaction. */
const ACCRUAL_USER_BATCH = 100;

/**
 * The leave-accrual sweep (docs/DECISIONS.md, "Leave choices"). Runs in the worker on a schedule: for each
 * active tenant it credits every active user's balances for the current year and the year the user joined.
 * The credit is idempotent, so a re-run or a missed run changes nothing it has already credited.
 */
@Injectable()
export class LeaveAccrualService {
  private readonly logger = new Logger(LeaveAccrualService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: LeaveRepository,
    private readonly balances: LeaveBalanceService,
    private readonly clock: Clock,
  ) {}

  /** Runs in the worker on a schedule, for every active tenant. Returns how many users it processed. */
  async sweep(): Promise<number> {
    let users = 0;
    for (const tenantId of await this.prisma.activeTenantIds()) {
      try {
        users += await this.sweepTenant(tenantId);
      } catch (error) {
        this.logger.error('Leave accrual failed for tenant ' + tenantId + ': ' + (error as Error).message);
      }
    }
    return users;
  }

  private async sweepTenant(tenantId: string): Promise<number> {
    const { asOf, timezone, userIds } = await this.prisma.withTenant(tenantId, async (tx) => {
      const tz = await this.repo.tenantTimezone(tx, tenantId);
      const active = await tx.user.findMany({ where: { status: 'ACTIVE' }, select: { id: true }, orderBy: { id: 'asc' } });
      return { asOf: localDate(this.clock.now(), tz), timezone: tz, userIds: active.map((row) => row.id) };
    });
    for (let i = 0; i < userIds.length; i += ACCRUAL_USER_BATCH) {
      const batch = userIds.slice(i, i + ACCRUAL_USER_BATCH);
      await this.prisma.withTenant(tenantId, async (tx) => {
        const types = await this.repo.listTypes(tx, false);
        for (const userId of batch) {
          await this.accrueUser(tx, tenantId, userId, types, asOf, timezone);
        }
      });
    }
    return userIds.length;
  }

  private async accrueUser(tx: TenantTransaction, tenantId: string, userId: string, types: LeaveTypeRecord[], asOf: string, timezone: string): Promise<void> {
    if (types.length === 0) {
      return;
    }
    const periods: ActivePeriod[] = (await this.repo.activePeriods(tx, userId)).map((period) => ({
      startedOn: localDate(period.startedAt, timezone),
      endedOn: period.endedAt ? localDate(period.endedAt, timezone) : null,
    }));
    const join = joinDateOf(periods);
    if (join === null) {
      return;
    }
    const years = [...new Set([Number(asOf.slice(0, 4)), Number(join.slice(0, 4))])];
    for (const type of types) {
      for (const year of years) {
        await this.balances.accrue(tx, tenantId, userId, type.id, year, asOf, type.accrual, type.accrualDays.toNumber(), join);
      }
    }
  }
}
