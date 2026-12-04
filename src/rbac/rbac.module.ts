import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AccessService } from './access.service.js';
import { AdminController } from './admin.controller.js';
import { MeController } from './me.controller.js';
import { RbacRepository } from './rbac.repository.js';
import { RolesService } from './roles.service.js';
import { ScopeService } from './scope.service.js';
import { UserAdminService } from './user-admin.service.js';

@Module({
  imports: [AuthModule],
  controllers: [AdminController, MeController],
  providers: [RbacRepository, AccessService, ScopeService, RolesService, UserAdminService],
  exports: [AccessService, ScopeService, RolesService, UserAdminService],
})
export class RbacModule {}
