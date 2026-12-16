export interface InvitationMessage {
  locale: string;
  tenantName: string;
  email: string;
  signInUrl: string;
  expiresAt: Date | null;
}

export interface RenderedInvitationEmail {
  subject: string;
  text: string;
}

type Locale = 'en' | 'hi';

/** 2026-12-11 09:30 UTC. The worker does not know every invitee's timezone. */
function formatUtc(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** No code, link token, or password: the invitee sets a password with the password reset flow. */
const INVITATION: Record<Locale, (m: InvitationMessage, expires: string | null) => RenderedInvitationEmail> = {
  en: (m, expires) => ({
    subject: `You are invited to ${m.tenantName} on Task Tracker`,
    text: [
      `${m.tenantName} added you to Task Tracker. Set a password to sign in:`,
      [
        `1. Open ${m.signInUrl}/reset?invite=1`,
        '2. Request a code. You can also use "Forgot password" on the sign-in page.',
        `3. Enter this email address: ${m.email}`,
        '4. Enter the code we email you, then choose your password.',
      ].join('\n'),
      expires
        ? `This invitation expires at ${expires}. After that, ask your administrator to send a new one.`
        : 'Ask your administrator if you need help signing in.',
      'If you did not expect this email, you can ignore it.',
    ].join('\n\n'),
  }),
  hi: (m, expires) => ({
    subject: `Task Tracker पर ${m.tenantName} में आपको आमंत्रित किया गया है`,
    text: [
      `${m.tenantName} ने आपको Task Tracker में जोड़ा है। साइन इन करने के लिए पासवर्ड सेट करें:`,
      [
        `1. ${m.signInUrl}/reset?invite=1 खोलें`,
        '2. कोड माँगें। आप साइन इन पेज पर "पासवर्ड भूल गए" भी चुन सकते हैं।',
        `3. यह ईमेल पता दर्ज करें: ${m.email}`,
        '4. हम जो कोड ईमेल करेंगे उसे दर्ज करें, फिर अपना पासवर्ड चुनें।',
      ].join('\n'),
      expires
        ? `यह आमंत्रण ${expires} पर समाप्त हो जाएगा। उसके बाद, अपने व्यवस्थापक से नया आमंत्रण भेजने को कहें।`
        : 'साइन इन करने में मदद चाहिए तो अपने व्यवस्थापक से पूछें।',
      'अगर आपको इस ईमेल की उम्मीद नहीं थी, तो आप इसे अनदेखा कर सकते हैं।',
    ].join('\n\n'),
  }),
};

export function renderInvitation(message: InvitationMessage): RenderedInvitationEmail {
  const locale: Locale = message.locale === 'hi' ? 'hi' : 'en';
  return INVITATION[locale](message, message.expiresAt ? formatUtc(message.expiresAt) : null);
}
