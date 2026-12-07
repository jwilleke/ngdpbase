import type { ChannelProvider, OutboundMessage, SendResult, Purpose } from './types.js';

/**
 * Notices in the site (#2663): no address, no consent record, never off (R9).
 * Notices are stored by NotificationManager; this provider has nothing to send.
 */
export default class InAppChannel implements ChannelProvider {
  readonly id = 'in-app';
  readonly label = 'Notices in the site';
  readonly purposes: readonly Purpose[] = ['notice'];
  readonly addressKind = null;
  readonly credentialKind = null;

  state(): { offered: boolean } {
    return { offered: true };
  }

  send(_to: unknown, _message: OutboundMessage): Promise<SendResult> {
    return Promise.resolve({ ok: true });
  }
}
