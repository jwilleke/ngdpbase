import type { ChannelProvider, AddressRef, OutboundMessage, SendResult, Purpose } from './types.js';

interface MailSender {
  isEnabled?(): boolean;
  send(message: { to: string; subject: string; text: string; html?: string }): Promise<void>;
}

/**
 * Email (#2663). Wraps EmailManager.send, so its failure notice and degraded
 * state stay as they are.
 */
export default class EmailChannel implements ChannelProvider {
  readonly id = 'email';
  readonly label = 'Email';
  readonly purposes: readonly Purpose[] = ['signin-link', 'notice'];
  readonly addressKind = 'email' as const;
  readonly credentialKind = 'email' as const;

  constructor(private readonly mail: () => MailSender | null, private readonly enabled: () => boolean) {}

  state(): { offered: boolean; reason?: string } {
    if (!this.enabled()) return { offered: false, reason: 'Email is turned off on this site' };
    const mail = this.mail();
    if (!mail || mail.isEnabled?.() === false) return { offered: false, reason: 'This site cannot send email' };
    return { offered: true };
  }

  async send(to: AddressRef, message: OutboundMessage): Promise<SendResult> {
    const mail = this.mail();
    if (!mail) return { ok: false, reason: 'no mail' };
    try {
      await mail.send({ to: to.subject, subject: message.subject, text: message.text, html: message.html });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.name : 'send failed' };
    }
  }
}
