export type SecurityNoticeKind = 'mfa_reset';

export interface SecurityNoticeMessage {
  kind: SecurityNoticeKind;
  locale: string;
  occurredAt: Date;
}

export interface RenderedNoticeEmail {
  subject: string;
  text: string;
}

type Locale = 'en' | 'hi';

/** 2026-12-03 09:30 UTC. The user's timezone is not known to the worker for every account. */
function formatUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

const MFA_RESET: Record<Locale, (when: string) => RenderedNoticeEmail> = {
  en: (when) => ({
    subject: 'Two-step sign-in was turned off on your Task Tracker account',
    text: [
      `An administrator turned off two-step sign-in (MFA) for your account at ${when}. You were signed out on all devices.`,
      'Sign in again and set up your authenticator app to turn it back on.',
      'If you did not ask for this, contact your administrator now.',
    ].join('\n\n'),
  }),
  hi: (when) => ({
    subject: 'आपके Task Tracker खाते पर दो-चरणीय साइन-इन बंद कर दिया गया',
    text: [
      `एक व्यवस्थापक ने ${when} पर आपके खाते के लिए दो-चरणीय साइन-इन (MFA) बंद कर दिया। आपको सभी डिवाइस पर साइन आउट कर दिया गया है।`,
      'फिर से साइन इन करें और इसे वापस चालू करने के लिए अपना ऑथेंटिकेटर ऐप सेट करें।',
      'अगर आपने इसके लिए नहीं कहा था, तो अभी अपने व्यवस्थापक से संपर्क करें।',
    ].join('\n\n'),
  }),
};

export function renderSecurityNotice(message: SecurityNoticeMessage): RenderedNoticeEmail {
  const locale: Locale = message.locale === 'hi' ? 'hi' : 'en';
  return MFA_RESET[locale](formatUtc(message.occurredAt));
}
