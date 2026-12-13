/**
 * Sends a guest's one-time code (shares.ts `requestCode`) through Resend's HTTPS API. The only outbound request guest sharing
 * makes, to a fixed endpoint, with the deployment's own settings (lib/shareKeys.ts `emailSettings`). The email holds the code and
 * nothing else: no link, no key, no skill, no sender. Nothing about the address or the code is logged, only that a send failed and
 * the provider's status.
 */
import { v } from 'convex/values';
import { internalAction } from './_generated/server';
import { emailSettings, openDelivery } from './lib/shareKeys';
import { SHARE_LIMITS } from '../packages/protocol/shares';

export const RESEND_ENDPOINT = 'https://api.resend.com/emails';

export function codeEmail(code: string) {
  const minutes = Math.round(SHARE_LIMITS.codeTtlMs / 60_000);
  return {
    subject: `Your Kiln code: ${code}`,
    text: [
      `Your code to open a skill someone shared with you in Kiln is ${code}`,
      '',
      `It works for ${minutes} minutes. Type it where you asked for it.`,
      '',
      'If you didn’t ask for a code, you can ignore this email. Nobody can open the skill with your address alone.',
    ].join('\n'),
  };
}

export const deliver = internalAction({
  args: { sealed: v.string() },
  handler: async (_ctx, args) => {
    const settings = emailSettings();
    if (!settings) { console.warn('kiln-share: email codes are not configured; nothing sent'); return { sent: false }; }
    const delivery = await openDelivery(args.sealed);
    if (!delivery) { console.warn('kiln-share: a code delivery could not be opened; nothing sent'); return { sent: false }; }
    const body = { from: settings.from, to: [delivery.to], ...codeEmail(delivery.code) };
    try {
      const response = await fetch(RESEND_ENDPOINT, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: `Bearer ${settings.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!response.ok) { console.warn(`kiln-share: the email provider refused a code (HTTP ${response.status})`); return { sent: false }; }
      return { sent: true };
    } catch {
      console.warn('kiln-share: the email provider could not be reached');
      return { sent: false };
    }
  },
});
