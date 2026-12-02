import nodemailer, { type Transporter } from 'nodemailer';
import type { Env } from '../../config/env.js';
import type { Secrets } from '../../config/secrets.js';
import { renderOtpEmail } from './otp-messages.js';
import type { OtpMessage, OtpSender } from './otp-sender.js';

/** Port 465 uses implicit TLS. Other ports upgrade with STARTTLS, which production requires. */
export function createSmtpTransport(env: Env, secrets: Secrets): Transporter {
  const implicitTls = env.SMTP_PORT === 465;
  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: implicitTls,
    requireTLS: env.NODE_ENV === 'production' && !implicitTls,
    auth: secrets.smtpAuth,
    logger: false,
    debug: false,
  });
}

export class EmailOtpSender implements OtpSender {
  readonly channel = 'EMAIL' as const;

  constructor(
    private readonly transport: Transporter,
    private readonly from: string,
  ) {}

  async send(recipient: string, message: OtpMessage): Promise<void> {
    const { subject, text } = renderOtpEmail(message);
    await this.transport.sendMail({ from: { name: 'Task Tracker', address: this.from }, to: recipient, subject, text });
  }
}
