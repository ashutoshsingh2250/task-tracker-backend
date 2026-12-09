import { Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client.js';
import type { ReportFormat } from '../generated/prisma/client.js';
import type { TenantTransaction } from '../prisma/prisma.service.js';

const EXPORT_SELECT = {
  id: true,
  userId: true,
  reportType: true,
  format: true,
  params: true,
  status: true,
  objectKey: true,
  scopeUserIds: true,
  error: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ReportExportSelect;

export type ExportRecord = Prisma.ReportExportGetPayload<{ select: typeof EXPORT_SELECT }>;

const SCHEDULE_SELECT = {
  id: true,
  userId: true,
  reportType: true,
  format: true,
  params: true,
  intervalDays: true,
  nextRunAt: true,
  lastRunLocalDate: true,
  scopeUserIds: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.ReportScheduleSelect;

export type ScheduleRecord = Prisma.ReportScheduleGetPayload<{ select: typeof SCHEDULE_SELECT }>;

export interface NewExport {
  tenantId: string;
  userId: string | null;
  reportType: string;
  format: ReportFormat;
  params: Prisma.InputJsonObject;
  scopeUserIds: string[] | null;
  createdAt: Date;
}

export interface NewSchedule {
  tenantId: string;
  userId: string;
  reportType: string;
  format: ReportFormat;
  params: Prisma.InputJsonObject;
  intervalDays: number;
  nextRunAt: Date;
  scopeUserIds: string[] | null;
}

/** Prisma access for report exports and scheduled reports. Every method runs inside withTenant. */
@Injectable()
export class ReportsRepository {
  /** Creates the export request as QUEUED, remembering the requester's reach for the worker. */
  createExport(tx: TenantTransaction, data: NewExport): Promise<ExportRecord> {
    return tx.reportExport.create({ data: { ...data, scopeUserIds: data.scopeUserIds ?? Prisma.DbNull, status: 'QUEUED' }, select: EXPORT_SELECT });
  }

  /** The export row in the tenant, or null when it is not one of the tenant's. */
  findExport(tx: TenantTransaction, id: string): Promise<ExportRecord | null> {
    return tx.reportExport.findUnique({ where: { id }, select: EXPORT_SELECT });
  }

  /**
   * A worker claiming a QUEUED export to RUNNING. The conditional update is how two workers avoid
   * doing the work twice: only the one that flips the status goes on. The transition runs through the
   * report_export_transition SECURITY DEFINER function, so the app role never needs UPDATE.
   */
  async claimForRunning(tx: TenantTransaction, id: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT public.report_export_transition(${id}::uuid, 'RUNNING'::"ReportExportStatus") AS n`;
    return (row?.n ?? 0) === 1;
  }

  /** Marks the running export READY, writing the object key where the file was uploaded. */
  async markReady(tx: TenantTransaction, id: string, objectKey: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT public.report_export_transition(${id}::uuid, 'READY'::"ReportExportStatus", ${objectKey}) AS n`;
    return (row?.n ?? 0) === 1;
  }

  /** Marks an export FAILED, recording a safe error class. */
  async markFailed(tx: TenantTransaction, id: string, error: string): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT public.report_export_transition(${id}::uuid, 'FAILED'::"ReportExportStatus", NULL, ${error}) AS n`;
    return (row?.n ?? 0) === 1;
  }

  // ------------------------------------------------- scheduled reports

  createSchedule(tx: TenantTransaction, data: NewSchedule): Promise<ScheduleRecord> {
    return tx.reportSchedule.create({ data: { ...data, scopeUserIds: data.scopeUserIds ?? Prisma.DbNull }, select: SCHEDULE_SELECT });
  }

  listSchedules(tx: TenantTransaction, userId: string): Promise<ScheduleRecord[]> {
    return tx.reportSchedule.findMany({ where: { userId }, select: SCHEDULE_SELECT, orderBy: { createdAt: 'asc' } });
  }

  findSchedule(tx: TenantTransaction, id: string): Promise<ScheduleRecord | null> {
    return tx.reportSchedule.findUnique({ where: { id }, select: SCHEDULE_SELECT });
  }

  /** Deletes the caller's schedule; the sweep will not claim it again. */
  async deleteSchedule(tx: TenantTransaction, id: string): Promise<void> {
    await tx.reportSchedule.delete({ where: { id } });
  }

  /** Schedules due now, across a tenant, for the sweep to claim. */
  dueSchedules(tx: TenantTransaction, now: Date): Promise<ScheduleRecord[]> {
    return tx.reportSchedule.findMany({ where: { nextRunAt: { lte: now } }, select: SCHEDULE_SELECT, orderBy: { nextRunAt: 'asc' } });
  }

  /**
   * The worker claiming a due schedule: claims only when nextRunAt is still due and the local run date
   * is not the one already sent, so a late sweep never re-sends a local day. Runs through the
   * report_schedule_claim SECURITY DEFINER function; the next run is intervalDays after the claimed run date.
   */
  async claimSchedule(tx: TenantTransaction, id: string, runLocalDate: Date, nextRunAt: Date): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ n: number }[]>`
      SELECT public.report_schedule_claim(${id}::uuid, ${runLocalDate}, ${nextRunAt}) AS n`;
    return (row?.n ?? 0) === 1;
  }

  /** The owner's email and locale, so a scheduled report lands with them. */
  scheduleOwner(tx: TenantTransaction, userId: string): Promise<{ email: string; locale: string } | null> {
    return tx.user.findFirst({ where: { id: userId, status: 'ACTIVE' }, select: { email: true, locale: true } });
  }
}