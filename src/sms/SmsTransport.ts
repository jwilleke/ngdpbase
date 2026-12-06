export type SmsKind = 'signin-link' | 'verification' | 'notice';

export interface SmsSendOutcome {
  accepted: boolean;
  providerMessageId?: string;
  /** Why the provider refused; shown to the operator, so it must not carry the number. */
  reason?: string;
}

export type SmsDeliveryStatus = 'delivered' | 'failed' | 'pending' | 'unknown';

/**
 * What a text-message transport implements (#1707): sending, and nothing
 * else. Throttling and audit are `SmsChannel`'s, so a transport cannot skip them.
 */
export interface SmsTransport {
  readonly id: string;
  /** Fully configured and usable now; the reason is for the operator. */
  state(): { configured: boolean; reason?: string };
  /** One message to one E.164 number. A refusal by the provider is an outcome, not a throw. */
  send(to: string, body: string): Promise<SmsSendOutcome>;
  /** Delivery status, where the provider reports it. */
  deliveryStatus?(providerMessageId: string): Promise<SmsDeliveryStatus>;
}
