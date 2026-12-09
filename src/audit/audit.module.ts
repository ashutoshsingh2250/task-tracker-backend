import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { AuthModule } from '../auth/auth.module.js';
import { Clock, SystemClock } from '../common/clock.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { REPORT_STORAGE, type ExportStorage } from '../reports/export-storage.js';
import { ReportsModule } from '../reports/reports.module.js';
import { AuditController } from './audit.controller.js';
import { AuditExportProcessor, AuditExportScheduler, AuditExportWorker, AUDIT_EXPORTS_QUEUE, type AuditExportJob } from './audit-export.processor.js';
import { AuditRepository } from './audit-read.repository.js';
import { AuditService } from './audit.service.js';

@Module({
  imports: [PrismaModule, AuthModule, RbacModule, ReportsModule, BullModule.registerQueue({ name: AUDIT_EXPORTS_QUEUE })],
  controllers: [AuditController],
  providers: [
    { provide: Clock, useClass: SystemClock },
    AuditRepository,
    {
      provide: AuditService,
      inject: [PrismaService, AuditRepository, Clock, REPORT_STORAGE, getQueueToken(AUDIT_EXPORTS_QUEUE)],
      useFactory: (prisma: PrismaService, repo: AuditRepository, clock: Clock, storage: ExportStorage, queue: Queue<AuditExportJob>) => new AuditService(prisma, repo, clock, storage, queue),
    },
    AuditExportWorker,
    AuditExportProcessor,
    { provide: AuditExportScheduler, inject: [getQueueToken(AUDIT_EXPORTS_QUEUE)], useFactory: (queue: Queue) => new AuditExportScheduler(queue) },
  ],
  exports: [AuditService, AuditRepository, AuditExportWorker],
})
export class AuditModule {}
