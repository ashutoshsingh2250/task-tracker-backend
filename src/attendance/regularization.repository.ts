import { Injectable } from '@nestjs/common';
import type { ApprovalStatus, Prisma, RegularizationCorrectionType } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';
import { toDateColumn } from './attendance-rules.js';

const REQUEST_SELECT = {
  id: true,
  userId: true,
  workDate: true,
  correctionType: true,
  proposedIn: true,
  proposedOut: true,
  reason: true,
  status: true,
  reviewerId: true,
  reviewedAt: true,
  reviewNote: true,
  supersededByRequestId: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.RegularizationRequestSelect;

export type RegularizationRecord = Prisma.RegularizationRequestGetPayload<{ select: typeof REQUEST_SELECT }>;

const PENDING_SELECT = { ...REQUEST_SELECT, user: { select: { id: true, name: true, employeeCode: true } } } satisfies Prisma.RegularizationRequestSelect;

export type PendingRegularizationRecord = Prisma.RegularizationRequestGetPayload<{ select: typeof PENDING_SELECT }>;

export interface NewRegularizationRequest {
  tenantId: string;
  userId: string;
  workDate: string;
  correctionType: RegularizationCorrectionType;
  proposedIn: Date;
  proposedOut: Date;
  reason: string;
  /** From the clock, at millisecond precision, so list cursors compare exactly. */
  createdAt: Date;
}

/** Position after the last item of the previous page: its createdAt (ISO) and id. */
export interface CreatedCursor {
  createdAt: Date;
  id: string;
}

@Injectable()
export class RegularizationRepository {
  /** Serializes one user's new requests, so the open-request limit and the one-per-date rule cannot race. */
  async lockRequester(tx: TenantTransaction, userId: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`regularization-requester:${userId}`}, 0))`;
  }

  /**
   * The requester's user row, FOR SHARE until the transaction ends. Deactivation and shift assignment
   * changes lock it for update, so the active-period and assignment checks see a settled state.
   */
  async shareRequester(tx: TenantTransaction, userId: string): Promise<void> {
    await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId}::uuid FOR SHARE`;
  }

  countOpen(tx: TenantTransaction, userId: string): Promise<number> {
    return tx.regularizationRequest.count({ where: { userId, status: 'PENDING' } });
  }

  /** Every request the user created from `since` on, whatever its status now. */
  countCreatedSince(tx: TenantTransaction, userId: string, since: Date): Promise<number> {
    return tx.regularizationRequest.count({ where: { userId, createdAt: { gte: since } } });
  }

  async hasOpen(tx: TenantTransaction, userId: string, workDate: string): Promise<boolean> {
    return (await tx.regularizationRequest.findFirst({ where: { userId, workDate: toDateColumn(workDate), status: 'PENDING' }, select: { id: true } })) !== null;
  }

  /** The approved request in force for the date (not superseded), if any. */
  async inForce(tx: TenantTransaction, userId: string, workDate: string): Promise<string | null> {
    const row = await tx.regularizationRequest.findFirst({
      where: { userId, workDate: toDateColumn(workDate), status: 'APPROVED', supersededByRequestId: null },
      select: { id: true },
    });
    return row?.id ?? null;
  }

  /** As inForce, locked FOR UPDATE until the transaction ends, so only one approval can supersede it. */
  async lockInForce(tx: TenantTransaction, userId: string, workDate: string): Promise<string | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`
      SELECT id::text AS id FROM regularization_requests
      WHERE "userId" = ${userId}::uuid AND "workDate" = ${workDate}::date AND status = 'APPROVED' AND "supersededByRequestId" IS NULL
      FOR UPDATE`;
    return rows[0]?.id ?? null;
  }

  /** Approved requests for the date, superseded ones included. */
  countApproved(tx: TenantTransaction, userId: string, workDate: string): Promise<number> {
    return tx.regularizationRequest.count({ where: { userId, workDate: toDateColumn(workDate), status: 'APPROVED' } });
  }

  /** Marks an approved request as replaced by `laterId`. Returns false if it is no longer in force. */
  async supersede(tx: TenantTransaction, earlierId: string, laterId: string): Promise<boolean> {
    const { count } = await tx.regularizationRequest.updateMany({
      where: { id: earlierId, status: 'APPROVED', supersededByRequestId: null },
      data: { supersededByRequestId: laterId },
    });
    return count === 1;
  }

  create(tx: TenantTransaction, data: NewRegularizationRequest): Promise<RegularizationRecord> {
    return tx.regularizationRequest.create({ data: { ...data, workDate: toDateColumn(data.workDate) }, select: REQUEST_SELECT });
  }

  /** The request, locked FOR UPDATE until the transaction ends, so one decision or cancel wins. */
  async lockRequest(tx: TenantTransaction, id: string): Promise<RegularizationRecord | null> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id::text AS id FROM regularization_requests WHERE id = ${id}::uuid FOR UPDATE`;
    return rows.length === 0 ? null : tx.regularizationRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /**
   * Moves a PENDING request to its next status. Returns null if it is no longer PENDING. The caller holds
   * the row lock, so this only guards against a caller that forgot it.
   */
  async closePending(
    tx: TenantTransaction,
    id: string,
    data: { status: Exclude<ApprovalStatus, 'PENDING'>; reviewerId?: string; reviewedAt?: Date; reviewNote?: string | null },
  ): Promise<RegularizationRecord | null> {
    const { count } = await tx.regularizationRequest.updateMany({ where: { id, status: 'PENDING' }, data });
    return count === 0 ? null : tx.regularizationRequest.findUnique({ where: { id }, select: REQUEST_SELECT });
  }

  /** The user's own requests, newest first. */
  listMine(tx: TenantTransaction, userId: string, status: ApprovalStatus | undefined, limit: number, after: CreatedCursor | null): Promise<RegularizationRecord[]> {
    return tx.regularizationRequest.findMany({
      where: { userId, ...(status ? { status } : {}), ...beforeCursor(after) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: REQUEST_SELECT,
    });
  }

  /** PENDING requests of the users in scope, the caller's own excluded, oldest first. */
  listPending(
    tx: TenantTransaction,
    users: Prisma.UserWhereInput,
    excludeUserId: string,
    limit: number,
    after: CreatedCursor | null,
  ): Promise<PendingRegularizationRecord[]> {
    const afterCursor = after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : {};
    return tx.regularizationRequest.findMany({
      where: { status: 'PENDING', userId: { not: excludeUserId }, user: users, ...afterCursor },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      select: PENDING_SELECT,
    });
  }
}

function beforeCursor(after: CreatedCursor | null) {
  return after ? { OR: [{ createdAt: { lt: after.createdAt } }, { createdAt: after.createdAt, id: { lt: after.id } }] } : {};
}
