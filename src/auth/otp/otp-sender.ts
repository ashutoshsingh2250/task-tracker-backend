import type { OtpChannel, OtpPurpose } from '../../generated/prisma/client.js';

export interface OtpMessage {
  purpose: OtpPurpose;
  code: string;
  locale: string;
  expiresInMinutes: number;
}

/** Delivers a one-time code. Implementations must never log the code or the message body. */
export interface OtpSender {
  readonly channel: OtpChannel;
  send(recipient: string, message: OtpMessage): Promise<void>;
}

/** SMS delivery. Interface only: Phase 1 has no SMS provider (PROJECT_SPEC.md Section 8.1). */
export type SmsOtpSender = OtpSender & { readonly channel: 'SMS' };

export const OTP_SENDERS = Symbol('OTP_SENDERS');
