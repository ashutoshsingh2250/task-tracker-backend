import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { type DynamicModule, Module } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { AuthModule } from '../auth/auth.module.js';
import { ConfigModule } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { NotificationsController } from './notifications.controller.js';
import { NotificationsService } from './notifications.service.js';
import { EMAIL_NOTIFICATION_QUEUE, NotificationDispatchService, NotificationEventService, PUSH_NOTIFICATION_QUEUE, type DeliveryJob } from './notification-delivery.js';
import { configurePush, notificationPushClient } from './notification-delivery.processor.js';

@Module({})
export class NotificationsModule {
  static forRoot(env: Env, secrets: Secrets): DynamicModule {
    const push = configurePush(env, secrets, notificationPushClient);
    return {
      module: NotificationsModule,
      imports: [AuthModule, RbacModule, PrismaModule.forRoot(env.DATABASE_URL), ConfigModule.forRoot(env, secrets), BullModule.registerQueue({ name: EMAIL_NOTIFICATION_QUEUE }, { name: PUSH_NOTIFICATION_QUEUE })],
      controllers: [NotificationsController],
      providers: [
        {
          provide: NotificationsService,
          inject: [PrismaService, 'WEB_PUSH_PUBLIC_KEY'],
          useFactory: (prisma: PrismaService, key: string | null) => new NotificationsService(prisma, key),
        },
        {
          provide: NotificationDispatchService,
          inject: [getQueueToken(EMAIL_NOTIFICATION_QUEUE), getQueueToken(PUSH_NOTIFICATION_QUEUE)],
          useFactory: (email: Queue<DeliveryJob>, pushQueue: Queue<DeliveryJob>) => new NotificationDispatchService(email, pushQueue),
        },
        NotificationEventService,
        { provide: 'WEB_PUSH_PUBLIC_KEY', useValue: push.publicKey },
      ],
      exports: [NotificationEventService],
    };
  }
}
