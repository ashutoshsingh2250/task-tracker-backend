import { Injectable } from '@nestjs/common';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { PrismaService } from '../prisma/prisma.service.js';
import type { Access } from '../rbac/access.js';
import { NotFoundError } from '../rbac/rbac.errors.js';
import { ScopeService } from '../rbac/scope.service.js';
import { AttendanceDayService } from './attendance-day.service.js';
import { auditAttendanceChange } from './attendance-common.js';
import { fromDateColumn } from './attendance-rules.js';
import { AttendanceViewsRepository, type ReviewRecord } from './attendance-views.repository.js';
import type { ReviewDecisionValue } from './attendance-views.dto.js';
import { PunchAlreadyReviewedError, PunchNotReviewableError, SelfReviewError } from './attendance.errors.js';
import { PunchRepository } from './punch.repository.js';
import { type StoredDayView, storedDayView } from './regularization.service.js';

export interface PunchReviewView {
  id: string;
  punchId: string;
  userId: string;
  reviewerId: string;
  decision: ReviewDecisionValue;
  comment: string;
  createdAt: string;
}

export interface PunchReviewResult {
  review: PunchReviewView;
  day: StoredDayView | null;
}

/**
 * Reviews of flagged punches (docs/DECISIONS.md, "Attendance views and flagged-punch review"). One review per
 * punch, never by its owner. A rejection takes the punch out of attendance (the day, the check-in state, the
 * duplicate check, and the travel anchor) and recomputes its day in the same transaction, finalized or not.
 */
@Injectable()
export class PunchReviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: AttendanceViewsRepository,
    private readonly punches: PunchRepository,
    private readonly days: AttendanceDayService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
  ) {}

  /**
   * The owner's user row lock serializes the review with the owner's punches (which read the last counted
   * punch under the same lock) and with other reviews of their punches; the conditional insert lets one
   * review of a punch win.
   */
  async review(ctx: AuthContext, access: Access, punchId: string, input: { decision: ReviewDecisionValue; comment: string }, meta: RequestMeta): Promise<PunchReviewResult> {
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const target = await this.repo.findReviewTarget(tx, punchId);
      if (!target) {
        throw new NotFoundError('Punch');
      }
      await this.scope.assertUser(tx, access, 'attendance:approve', target.userId);
      if (target.userId === ctx.userId) {
        throw new SelfReviewError();
      }
      if (target.status !== 'FLAGGED' || target.source === 'REGULARIZATION') {
        throw new PunchNotReviewableError(target.status);
      }
      if (target.reviews.length > 0) {
        throw new PunchAlreadyReviewedError();
      }
      await this.punches.lockActor(tx, target.userId);
      const review = await this.repo.insertReview(tx, {
        tenantId: ctx.tenantId,
        punchId: target.id,
        userId: target.userId,
        reviewerId: ctx.userId,
        decision: input.decision,
        comment: input.comment,
        createdAt: this.clock.now(),
      });
      if (!review) {
        throw new PunchAlreadyReviewedError();
      }
      await auditAttendanceChange(tx, ctx, meta, { action: 'punch.reviewed', entityType: 'PunchReview', entityId: review.id, after: reviewAuditView(review) });
      if (!target.workDate) {
        return { review: reviewView(review), day: null };
      }
      const workDate = fromDateColumn(target.workDate);
      const day =
        review.decision === 'REJECTED'
          ? await this.days.applyPunchRejection(tx, ctx.tenantId, target.userId, workDate, review.id)
          : await this.punches.findDay(tx, target.userId, workDate);
      return { review: reviewView(review), day: day ? storedDayView(day) : null };
    });
  }
}

/** The comment is free text in an append-only table, so the audit row keeps only its length. */
function reviewAuditView(review: ReviewRecord) {
  return {
    punchId: review.punchId,
    userId: review.userId,
    reviewerId: review.reviewerId,
    decision: review.decision,
    commentLength: review.comment.length,
  };
}

function reviewView(review: ReviewRecord): PunchReviewView {
  return {
    id: review.id,
    punchId: review.punchId,
    userId: review.userId,
    reviewerId: review.reviewerId,
    decision: review.decision,
    comment: review.comment,
    createdAt: review.createdAt.toISOString(),
  };
}
