import { Injectable, Logger } from '@nestjs/common';
import { Clock } from '../common/clock.js';
import { addDays, localDate } from '../common/timezone.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { RecomputeDispatcher } from './attendance-day.service.js';
import { RecomputeRepository } from './recompute.repository.js';

/**
 * Older dates are finalized (the regularization window is at most 60 days) or about to be, so a request
 * never reaches back further. Dates after tomorrow (UTC; local today is at most a day ahead) have no
 * attendance to change yet.
 */
export const RECOMPUTE_REQUEST_LOOKBACK_DAYS = 62;

/**
 * Asks the worker to recompute dates after a change to what decides them: a holiday, a shift assignment,
 * or (deliverable 10) leave. The request is a row written in the caller's transaction, so it commits or
 * rolls back with the change and survives a Redis outage; the worker's sweep picks it up within
 * RECOMPUTE_SWEEP_EVERY_MS even if the nudge after the commit is lost.
 */
@Injectable()
export class RecomputeRequests {
  private readonly logger = new Logger(RecomputeRequests.name);

  constructor(
    private readonly repo: RecomputeRepository,
    private readonly dispatcher: RecomputeDispatcher,
    private readonly clock: Clock,
  ) {}

  /**
   * Recompute one user's days from `from` to `to` (YYYY-MM-DD, inclusive). Call inside the transaction
   * that makes the change, then nudge() after it commits. Finalized days are left as they are. Returns
   * false when no date in the range can change.
   */
  recomputeRange(tx: TenantTransaction, tenantId: string, userId: string, from: string, to: string, reason: string): Promise<boolean> {
    return this.request(tx, { tenantId, userId, from, to, reason });
  }

  /** Recompute the days of every user at a site, or of the whole tenant when siteId is null. */
  recomputeSite(tx: TenantTransaction, tenantId: string, siteId: string | null, from: string, to: string, reason: string): Promise<boolean> {
    return this.request(tx, { tenantId, siteId, from, to, reason });
  }

  /** After the commit: has the worker start now instead of at the next sweep. Never throws. */
  async nudge(tenantId: string): Promise<void> {
    await this.dispatcher.drain({ tenantId }).catch((error: unknown) => {
      this.logger.warn(`Could not queue the attendance recompute drain for tenant ${tenantId}: ${(error as Error).message}`);
    });
  }

  private async request(
    tx: TenantTransaction,
    request: { tenantId: string; userId?: string; siteId?: string | null; from: string; to: string; reason: string },
  ): Promise<boolean> {
    const today = localDate(this.clock.now(), 'UTC');
    const from = maxDate(request.from, addDays(today, -RECOMPUTE_REQUEST_LOOKBACK_DAYS));
    const to = minDate(request.to, addDays(today, 1));
    if (from > to) {
      return false;
    }
    await this.repo.createRequest(tx, { ...request, from, to });
    return true;
  }
}

const maxDate = (a: string, b: string) => (a > b ? a : b);
const minDate = (a: string, b: string) => (a < b ? a : b);
