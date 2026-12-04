import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { RbacModule } from '../rbac/rbac.module.js';
import { AttendancePolicyService } from './attendance-policy.service.js';
import {
  AttendancePolicyController,
  GeofencesController,
  HolidaysController,
  ShiftAssignmentsController,
  ShiftsController,
  SiteAttendancePolicyController,
} from './attendance.controller.js';
import { AttendanceRepository } from './attendance.repository.js';
import { GeofencesService } from './geofences.service.js';
import { HolidaysService } from './holidays.service.js';
import { ShiftAssignmentsService } from './shift-assignments.service.js';
import { ShiftsService } from './shifts.service.js';

/** Attendance configuration (PROJECT_SPEC.md Section 8.3): policies, geofences, shifts, assignments, and holidays. */
@Module({
  imports: [AuthModule, RbacModule],
  controllers: [
    AttendancePolicyController,
    SiteAttendancePolicyController,
    GeofencesController,
    ShiftsController,
    ShiftAssignmentsController,
    HolidaysController,
  ],
  providers: [AttendanceRepository, AttendancePolicyService, GeofencesService, ShiftsService, ShiftAssignmentsService, HolidaysService],
  exports: [AttendancePolicyService],
})
export class AttendanceModule {}
