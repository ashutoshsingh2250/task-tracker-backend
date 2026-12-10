import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { TenantSettingsController } from './tenant-settings.controller.js';
import { TenantSettingsService } from './tenant-settings.service.js';

@Module({
  imports: [AuthModule, RbacModule],
  controllers: [TenantSettingsController],
  providers: [TenantSettingsService],
})
export class TenantsModule {}
