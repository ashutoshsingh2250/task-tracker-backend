import { Module } from '@nestjs/common';
import { AttendanceModule } from '../attendance/attendance.module.js';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { LeaveBalanceService } from './leave-balance.service.js';
import { LeaveCalendarService } from './leave-calendar.service.js';
import {
  LeaveBalancesController,
  LeaveCalendarController,
  LeaveRequestsController,
  LeaveTypesController,
} from './leave.controller.js';
import { LeaveRequestsService } from './leave-requests.service.js';
import { LeaveTypesService } from './leave-types.service.js';
import { LeaveRepository } from './leave.repository.js';

/**
 * Leave (PROJECT_SPEC.md Section 8.5; deliverable 10): tenant types, balances, requests, and the
 * manager-to-HR approval chain. Days recompute through AttendanceModule's RecomputeRequests; the
 * accrual sweep joins the worker entry point (docs/DECISIONS.md, "Leave choices").
 */
@Module({
  imports: [AuthModule, RbacModule, AttendanceModule],
  controllers: [LeaveTypesController, LeaveRequestsController, LeaveBalancesController, LeaveCalendarController],
  providers: [LeaveRepository, LeaveTypesService, LeaveBalanceService, LeaveRequestsService, LeaveCalendarService],
})
export class LeaveModule {}
