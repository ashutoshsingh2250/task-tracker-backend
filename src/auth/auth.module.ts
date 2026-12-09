import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { Clock, SystemClock } from '../common/clock.js';
import { AuthController, MfaController } from './auth.controller.js';
import { AuthRepository } from './auth.repository.js';
import { AuthService } from './auth.service.js';
import { KeyedHasher } from './keyed-hash.js';
import { MfaService } from './mfa.service.js';
import {
  QueueSecurityNoticeDispatcher,
  SECURITY_NOTICE_QUEUE,
  SecurityNoticeDispatcher,
} from './notice/security-notice.js';
import { OTP_DELIVERY_QUEUE, OtpDispatcher, QueueOtpDispatcher } from './otp/otp-delivery.js';
import { PasswordHasher } from './password-hasher.js';
import { SessionCookie } from './session-cookie.js';
import { SessionService } from './session.service.js';

@Module({
  imports: [BullModule.registerQueue({ name: OTP_DELIVERY_QUEUE }, { name: SECURITY_NOTICE_QUEUE })],
  controllers: [AuthController, MfaController],
  providers: [
    { provide: Clock, useClass: SystemClock },
    { provide: OtpDispatcher, useClass: QueueOtpDispatcher },
    { provide: SecurityNoticeDispatcher, useClass: QueueSecurityNoticeDispatcher },
    AuthRepository,
    KeyedHasher,
    PasswordHasher,
    SessionService,
    SessionCookie,
    AuthService,
    MfaService,
  ],
  exports: [Clock, AuthRepository, KeyedHasher, SessionService, SessionCookie, AuthService, SecurityNoticeDispatcher],
})
export class AuthModule {}
