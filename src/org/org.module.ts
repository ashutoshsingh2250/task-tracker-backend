import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { DepartmentsService } from './departments.service.js';
import { LegalEntitiesService } from './legal-entities.service.js';
import {
  DepartmentsController,
  LegalEntitiesController,
  OrgTreeController,
  SitesController,
  TeamsController,
} from './org.controller.js';
import { OrgRepository } from './org.repository.js';
import { OrgTreeService } from './org-tree.service.js';
import { SitesService } from './sites.service.js';
import { TeamsService } from './teams.service.js';

/** Org structure (PROJECT_SPEC.md Section 8.2): legal entities, sites, departments, and teams. */
@Module({
  imports: [AuthModule, RbacModule],
  controllers: [LegalEntitiesController, SitesController, DepartmentsController, TeamsController, OrgTreeController],
  providers: [OrgRepository, LegalEntitiesService, SitesService, DepartmentsService, TeamsService, OrgTreeService],
})
export class OrgModule {}
