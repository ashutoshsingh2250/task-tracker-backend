import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { AttendancePolicyService } from '../attendance/attendance-policy.service.js';
import { AttendanceDayService } from '../attendance/attendance-day.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { Clock, SystemClock } from '../common/clock.js';
import { ENV, SECRETS } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { ScopeService } from '../rbac/scope.service.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { createExportStorage, REPORT_STORAGE, type ExportStorage } from './export-storage.js';
import { ReportsDataRepository } from './reports-data.repository.js';
import { ReportsController } from './reports.controller.js';
import { ReportsQueries } from './reports-queries.js';
import { REPORT_EXPORTS_QUEUE, type ExportJob, ReportsWorkerService } from './reports.processor.js';
import { ReportsRepository } from './reports.repository.js';
import { ReportsService } from './reports.service.js';

/**
 * Dashboards and reports with exports (PROJECT_SPEC.md Section 8.8, deliverable 13). Standard reports
 * read inline with reports:read; a CSV, XLSX, or PDF export is queued and built by the worker, stored
 * in object storage, and handed back as a signed URL that expires after 15 minutes (reports:export).
 * Scheduled reports are generated and emailed on an interval by the worker's sweep. The Today screen
 * is a role-based aggregate of punch state, due tasks, and leave.
 */
@Module({
  imports: [AttendanceModule, PrismaModule, AuthModule, RbacModule, BullModule.registerQueue({ name: REPORT_EXPORTS_QUEUE })],
  controllers: [ReportsController],
  providers: [
    { provide: Clock, useClass: SystemClock },
    ReportsDataRepository,
    ReportsRepository,
    ReportsQueries,
    { provide: REPORT_STORAGE, inject: [ENV, SECRETS], useFactory: (env: Env, secrets: Secrets) => createExportStorage(env, secrets) },
    {
      provide: ReportsService,
      inject: [PrismaService, ReportsRepository, ReportsQueries, ScopeService, Clock, REPORT_STORAGE, getQueueToken(REPORT_EXPORTS_QUEUE), AttendancePolicyService, AttendanceDayService],
      useFactory: (prisma: PrismaService, repo: ReportsRepository, queries: ReportsQueries, scope: ScopeService, clock: Clock, storage: ExportStorage, queue: Queue<ExportJob>, policies: AttendancePolicyService, attendanceDays: AttendanceDayService) =>
        new ReportsService(prisma, repo, queries, scope, clock, storage, queue, policies, attendanceDays),
    },
    ReportsWorkerService,
  ],
  exports: [ReportsQueries, ReportsWorkerService, REPORT_STORAGE],
})
export class ReportsModule {}
