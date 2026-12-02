import type { OtpMessage } from './otp-sender.js';

export interface RenderedOtpEmail {
  subject: string;
  text: string;
}

type Locale = 'en' | 'hi';

const PASSWORD_RESET: Record<Locale, (code: string, minutes: number) => RenderedOtpEmail> = {
  en: (code, minutes) => ({
    subject: 'Your Task Tracker password reset code',
    text: [
      `Your password reset code is ${code}.`,
      `It expires in ${minutes} minutes and works once.`,
      'If you did not ask to reset your password, ignore this email. Your password stays the same.',
    ].join('\n\n'),
  }),
  hi: (code, minutes) => ({
    subject: 'आपका Task Tracker पासवर्ड रीसेट कोड',
    text: [
      `आपका पासवर्ड रीसेट कोड ${code} है।`,
      `यह ${minutes} मिनट में समाप्त हो जाएगा और केवल एक बार काम करेगा।`,
      'अगर आपने पासवर्ड रीसेट करने के लिए नहीं कहा, तो इस ईमेल को अनदेखा करें। आपका पासवर्ड नहीं बदलेगा।',
    ].join('\n\n'),
  }),
};

export function renderOtpEmail(message: OtpMessage): RenderedOtpEmail {
  const locale: Locale = message.locale === 'hi' ? 'hi' : 'en';
  return PASSWORD_RESET[locale](message.code, message.expiresInMinutes);
}
