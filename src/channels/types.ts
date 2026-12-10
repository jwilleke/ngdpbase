/**
 * The channel registry's types (#2663, design: docs/planning/channel-preferences-design.md).
 * A channel is a provider registered with ChannelManager; adding one does not
 * change the consent rules or the choice code.
 */

/**
 * The label of an `email` row added by the second-factor enrolment (#2702), so
 * it can be told from one added for notices, which is labelled `Email address`
 * (#2721). AuthManager writes it; ChannelManager's backfill reads it.
 */
export const EMAIL_FACTOR_LABEL = 'Email: approve sign-ins';

/** What a message is for. One consent scope per purpose. */
export type Purpose = 'signin-link' | 'notice';

/**
 * A verified address row, resolved by ChannelManager from its credentials-store
 * id. Only ChannelManager makes one, so a provider is never handed an address
 * a person typed (except through `sendVerification`).
 */
export interface AddressRef {
  /** The credentials row id; the consent subject. */
  readonly id: string;
  readonly kind: 'email' | 'sms';
  /** The address itself: lower-cased email, or E.164 number. */
  readonly subject: string;
}

/** One typed message; built from fixed templates, never free text from a page. */
export interface OutboundMessage {
  kind: 'verification' | Purpose;
  subject: string;
  text: string;
  html?: string;
}

export interface SendResult {
  ok: boolean;
  /** Why it was not sent; never contains the address. */
  reason?: string;
}

export interface ChannelProvider {
  /** 'email', 'text', 'in-app'. SMS and RCS are one channel, 'text' (D7). */
  readonly id: string;
  readonly label: string;
  readonly purposes: readonly Purpose[];
  /** What an address looks like, or null when there is none (in-app). */
  readonly addressKind: 'email' | 'phone' | null;
  /** The credentials-store kind that holds a verified address, or null. */
  readonly credentialKind: 'email' | 'sms' | null;
  /** Offered now? A false answer carries the reason, shown on /profile. */
  state(): { offered: boolean; reason?: string };
  /** A lightweight probe; absent means "healthy until a send fails". */
  health?(): Promise<{ ok: boolean; reason?: string }>;
  /** Send one typed message to one verified address row. */
  send(to: AddressRef, message: OutboundMessage): Promise<SendResult>;
}
