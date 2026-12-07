import { BullModule } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import { LoggerModule } from 'nestjs-pino';
import { ATTENDANCE_RECOMPUTE_QUEUE, AttendanceDayService } from './attendance/attendance-day.service.js';
import { AttendanceRecomputeProcessor, RecomputeSweepScheduler } from './attendance/attendance-recompute.processor.js';
import { PunchRepository } from './attendance/punch.repository.js';
import { RecomputeRepository } from './attendance/recompute.repository.js';
import { AuthRepository } from './auth/auth.repository.js';
import { KeyedHasher } from './auth/keyed-hash.js';
import {
  EmailSecurityNoticeSender,
  SECURITY_NOTICE_QUEUE,
  SECURITY_NOTICE_SENDER,
  SecurityNoticeService,
} from './auth/notice/security-notice.js';
import { SecurityNoticeProcessor } from './auth/notice/security-notice.processor.js';
import { createSmtpTransport, EmailOtpSender } from './auth/otp/email-otp-sender.js';
import { OTP_DELIVERY_QUEUE, OtpDeliveryService } from './auth/otp/otp-delivery.js';
import { OtpDeliveryProcessor } from './auth/otp/otp-delivery.processor.js';
import { OTP_SENDERS, type OtpSender } from './auth/otp/otp-sender.js';
import { Clock, SystemClock } from './common/clock.js';
import { loggerParams } from './common/logger.js';
import { ConfigModule } from './config/config.module.js';
import type { Env } from './config/env.js';
import type { Secrets } from './config/secrets.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { RbacRepository } from './rbac/rbac.repository.js';
import { ScopeService } from './rbac/scope.service.js';
import { EmailInvitationSender, INVITATION_SENDER, InvitationService, USER_INVITATION_QUEUE } from './users/invitation/invitation.js';
import { InvitationProcessor } from './users/invitation/invitation.processor.js';
import { UsersRepository } from './users/users.repository.js';
import { REMINDER_EMAIL_SENDER, TASK_MAINTENANCE_QUEUE, TASK_REMINDER_QUEUE, TaskMaintenanceService } from './tasks/task-maintenance.service.js';
import { TaskMaintenanceProcessor, TaskMaintenanceScheduler, TaskReminderProcessor, taskReminderSender } from './tasks/task-maintenance.processor.js';
import { LeaveAccrualService } from './leave/leave-accrual.service.js';
import { LeaveAccrualProcessor, LEAVE_ACCRUAL_QUEUE, LeaveAccrualScheduler } from './leave/leave-accrual.processor.js';
import { LeaveBalanceService } from './leave/leave-balance.service.js';
import { LeaveRepository } from './leave/leave.repository.js';

const SMTP_TRANSPORT = Symbol('SMTP_TRANSPORT');

@Module({})
export class WorkerModule {
  static forRoot(env: Env, secrets: Secrets): DynamicModule {
    return {
      module: WorkerModule,
      imports: [
        LoggerModule.forRoot(loggerParams(env)),
        ConfigModule.forRoot(env, secrets),
        BullModule.forRoot({ connection: { url: env.REDIS_URL } }),
        BullModule.registerQueue(
          { name: OTP_DELIVERY_QUEUE },
          { name: SECURITY_NOTICE_QUEUE },
          { name: USER_INVITATION_QUEUE },
          { name: ATTENDANCE_RECOMPUTE_QUEUE },
          { name: TASK_MAINTENANCE_QUEUE },
          { name: TASK_REMINDER_QUEUE },
          { name: LEAVE_ACCRUAL_QUEUE },
        ),
        PrismaModule.forRoot(env.DATABASE_URL),
      ],
      providers: [
        { provide: Clock, useClass: SystemClock },
        { provide: SMTP_TRANSPORT, useFactory: () => createSmtpTransport(env, secrets) },
        // Email only in Phase 1. An SmsOtpSender joins this list when an SMS provider is chosen.
        {
          provide: OTP_SENDERS,
          inject: [SMTP_TRANSPORT],
          useFactory: (transport: ReturnType<typeof createSmtpTransport>): OtpSender[] => [
            new EmailOtpSender(transport, env.SMTP_FROM),
          ],
        },
        {
          provide: SECURITY_NOTICE_SENDER,
          inject: [SMTP_TRANSPORT],
          useFactory: (transport: ReturnType<typeof createSmtpTransport>) => new EmailSecurityNoticeSender(transport, env.SMTP_FROM),
        },
        { provide: INVITATION_SENDER, inject: [SMTP_TRANSPORT], useFactory: (transport: ReturnType<typeof createSmtpTransport>) => new EmailInvitationSender(transport, env.SMTP_FROM) },
        {
          provide: REMINDER_EMAIL_SENDER,
          inject: [SMTP_TRANSPORT],
          useFactory: (transport: ReturnType<typeof createSmtpTransport>) => taskReminderSender(transport, env.SMTP_FROM),
        },
        AuthRepository,
        KeyedHasher,
        OtpDeliveryService,
        OtpDeliveryProcessor,
        SecurityNoticeService,
        SecurityNoticeProcessor,
        UsersRepository,
        InvitationService,
        InvitationProcessor,
        PunchRepository,
        RecomputeRepository,
        AttendanceDayService,
        AttendanceRecomputeProcessor,
        RecomputeSweepScheduler,
        TaskMaintenanceService,
        TaskMaintenanceProcessor,
        TaskReminderProcessor,
        TaskMaintenanceScheduler,
        RbacRepository,
        ScopeService,
        LeaveRepository,
        LeaveBalanceService,
        LeaveAccrualService,
        LeaveAccrualProcessor,
        LeaveAccrualScheduler,
      ],
    };
  }
}

