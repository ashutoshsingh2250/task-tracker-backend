import { AttendanceModule } from '../attendance/attendance.module.js';
import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { UserImportService } from './import/user-import.service.js';
import { InvitationDispatcher, QueueInvitationDispatcher, USER_INVITATION_QUEUE } from './invitation/invitation.js';
import { SelfServiceService } from './self-service.service.js';
import { UserWriter } from './user-writer.js';
import { UsersController } from './users.controller.js';
import { UsersRepository } from './users.repository.js';
import { UsersService } from './users.service.js';

@Module({
  imports: [AttendanceModule, AuthModule, RbacModule, BullModule.registerQueue({ name: USER_INVITATION_QUEUE })],
  controllers: [UsersController],
  providers: [
    { provide: InvitationDispatcher, useClass: QueueInvitationDispatcher },
    UsersRepository,
    UserWriter,
    UsersService,
    SelfServiceService,
    UserImportService,
  ],
})
export class UsersModule {}
