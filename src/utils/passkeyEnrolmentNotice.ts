/**
 * #3340: what a person is told after adding a passkey, and how a passkey is
 * named in the log and on the Profile page. One module, so the two always match.
 */

/** How many characters of a credential id appear in a log line and on the Profile page. */
const PREFIX_LENGTH = 8;

/** The first 8 characters of a credential id and three dots: enough to match a log line to a passkey, never the whole id. */
export function passkeyIdLabel(credentialId: string): string {
  return `${credentialId.slice(0, PREFIX_LENGTH)}...`;
}

/** The outcome of adding a passkey, as the browser's redirect names it. */
const NOTICES = {
  added: 'Passkey added.',
  stored: 'Passkey added. It also holds a copy of your vault key, so it unlocks your vault when you sign in with it.',
  pending: 'Passkey added. It supports unlocking your vault but gave no answer when asked, so no copy was saved yet. Remove it and add it again, and approve the second prompt your device shows.',
  unsupported: 'Passkey added. It signs you in, but this passkey does not support unlocking your vault. Sign in with your password or another passkey to open your vault.',
  'vault-locked': 'Passkey added. Your vault was locked, so no copy of your vault key was made for it. To give it one, unlock your vault, then remove this passkey and add it again.',
  failed: 'Passkey added. The copy of your vault key could not be saved, so it signs you in only. Unlock your vault, then remove this passkey and add it again.'
} as const;

export type PasskeyEnrolmentState = keyof typeof NOTICES;

/** The message for a state the page was given, or null for anything else: a link never supplies its own words. */
export function passkeyEnrolmentNotice(state: unknown): { state: PasskeyEnrolmentState; text: string } | null {
  if (typeof state !== 'string' || !Object.prototype.hasOwnProperty.call(NOTICES, state)) return null;
  return { state: state as PasskeyEnrolmentState, text: NOTICES[state as PasskeyEnrolmentState] };
}
