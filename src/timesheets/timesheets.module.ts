import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { PrismaModule } from '../prisma/prisma.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import {
  TimeEntriesController,
  TimesheetsApprovalsController,
  TimesheetsWeekController,
} from './timesheets.controller.js';
import { TimesheetsRepository } from './timesheets.repository.js';
import { TimesheetsService } from './timesheets.service.js';

/**
 * Timesheets (PROJECT_SPEC.md Section 8.6; deliverable 11): daily entries against tasks, in minutes, with
 * notes; one entry per user per day. The ISO week (Monday through Sunday) is submitted by the owner and
 * decided by an approver who reaches them (never their own week). A day whose logged time exceeds its
 * worked time by more than the tenant tolerance warns in the week view. The utilization report counts only
 * approved minutes (docs/DECISIONS.md, "Timesheets").
 */
@Module({
  imports: [PrismaModule, AuthModule, RbacModule],
  controllers: [TimeEntriesController, TimesheetsWeekController, TimesheetsApprovalsController],
  providers: [TimesheetsRepository, TimesheetsService],
})
export class TimesheetsModule {}
