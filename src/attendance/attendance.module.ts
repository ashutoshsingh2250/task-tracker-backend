import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ENV, SECRETS } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { ATTENDANCE_RECOMPUTE_QUEUE, AttendanceDayService, QueueRecomputeDispatcher, RecomputeDispatcher } from './attendance-day.service.js';
import { AttendancePolicyService } from './attendance-policy.service.js';
import {
  AttendancePolicyController,
  GeofencesController,
  HolidaysController,
  ShiftAssignmentsController,
  ShiftsController,
  SiteAttendancePolicyController,
} from './attendance.controller.js';
import { AttendanceViewsController } from './attendance-views.controller.js';
import { AttendanceViewsRepository } from './attendance-views.repository.js';
import { AttendanceViewsService } from './attendance-views.service.js';
import { AttendanceRepository } from './attendance.repository.js';
import { GeofencesService } from './geofences.service.js';
import { HolidaysService } from './holidays.service.js';
import { OfflineSyncController } from './offline-sync.controller.js';
import { OfflineSyncService } from './offline-sync.service.js';
import { PunchReviewService } from './punch-review.service.js';
import { PunchController } from './punch.controller.js';
import { PunchRepository } from './punch.repository.js';
import { PunchService } from './punch.service.js';
import { RecomputeRequests } from './recompute-requests.service.js';
import { RecomputeRepository } from './recompute.repository.js';
import { RegularizationController } from './regularization.controller.js';
import { RegularizationRepository } from './regularization.repository.js';
import { RegularizationService } from './regularization.service.js';
import { createSelfieStorage, SelfieStorage } from './selfie-storage.js';
import { ShiftAssignmentsService } from './shift-assignments.service.js';
import { ShiftsService } from './shifts.service.js';
import { NotificationDispatchService, NotificationEventService, EMAIL_NOTIFICATION_QUEUE, PUSH_NOTIFICATION_QUEUE } from '../notifications/notification-delivery.js';
import type { DeliveryJob } from '../notifications/notification-delivery.js';
import type { Queue } from 'bullmq';

/**
 * Attendance (PROJECT_SPEC.md Section 8.3): configuration (policies, geofences, shifts, assignments,
 * holidays), punching, and regularization. Day recomputes run in the worker.
 */
@Module({
  imports: [AuthModule, RbacModule, BullModule.registerQueue({ name: ATTENDANCE_RECOMPUTE_QUEUE }, { name: EMAIL_NOTIFICATION_QUEUE }, { name: PUSH_NOTIFICATION_QUEUE })],
  controllers: [
    AttendancePolicyController,
    SiteAttendancePolicyController,
    GeofencesController,
    ShiftsController,
    ShiftAssignmentsController,
    HolidaysController,
    PunchController,
    OfflineSyncController,
    RegularizationController,
    AttendanceViewsController,
  ],
  providers: [
    AttendanceRepository,
    AttendancePolicyService,
    GeofencesService,
    ShiftsService,
    ShiftAssignmentsService,
    HolidaysService,
    PunchRepository,
    RecomputeRepository,
    { provide: NotificationDispatchService, inject: [getQueueToken(EMAIL_NOTIFICATION_QUEUE), getQueueToken(PUSH_NOTIFICATION_QUEUE)], useFactory: (email: Queue<DeliveryJob>, push: Queue<DeliveryJob>) => new NotificationDispatchService(email, push) },
    NotificationEventService,
    AttendanceDayService,
    RecomputeRequests,
    PunchService,
    OfflineSyncService,
    RegularizationRepository,
    RegularizationService,
    AttendanceViewsRepository,
    AttendanceViewsService,
    PunchReviewService,
    { provide: RecomputeDispatcher, useClass: QueueRecomputeDispatcher },
    { provide: SelfieStorage, inject: [ENV, SECRETS], useFactory: (env: Env, secrets: Secrets) => createSelfieStorage(env, secrets) },
  ],
  // RecomputeRequests.recomputeRange is how leave (deliverable 10) asks for days to be recomputed.
  exports: [ShiftAssignmentsService, AttendancePolicyService, AttendanceDayService, RecomputeRequests],
})
export class AttendanceModule {}
