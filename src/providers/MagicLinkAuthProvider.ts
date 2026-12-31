/**
 * MagicLinkAuthProvider — passwordless authentication via one-time email links.
 *
 * Registered by AuthManager when `ngdpbase.auth.magic-link.enabled` is true.
 *
 * Flow:
 *   1. initiate()  — look up user by email, generate token, send link via mail transport
 *   2. verify()    — validate token (exists + not expired), return AuthResult
 *   3. consumeToken() — delete token; its return value gates the session (#1021)
 *
 * `verify()` being side-effect free is load-bearing, not incidental (#1019): the
 * route layer calls it twice, once on the GET that renders the sign-in
 * confirmation page and again on the POST that completes the login. Only the
 * POST consumes. Moving consumption into verify() would reintroduce the bug
 * where a mail scanner's link pre-fetch burns the token before the user clicks.
 *
 * Tokens are in-memory only — lost on restart, acceptable for the default 15-min TTL.
 *
 * A shared address (#2073): two or more accounts may hold one email. The link
 * then names no account; the person opening it chooses one of the accounts on
 * the address, and the link alone is enough for any of them (the mailbox is
 * the shared trust, operator 2026-10-25).
 *
 * @see AuthManager
 * @see BaseAuthProvider
 */

import * as crypto from 'crypto';
import { jobContextFromRequestWithReason } from '../context/JobContext.js';
import { systemPrincipalOf } from '../context/bootActions.js';
import type {
  AuthProvider,
  AuthInitiateContext,
  AuthVerifyCredentials,
  AuthResult,
  FactorDescription
} from './BaseAuthProvider.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';
import type UserManager from '../managers/UserManager.js';
import type { MailProvider } from '../mail/MailProvider.js';
import { deriveUsername } from '../utils/deriveUsername.js';
import logger from '../utils/logger.js';
import { emailDomain, errorForLog } from '../utils/emailForLog.js';

interface TokenEntry {
  /**
   * The account this token signs in as. For a new account (#1026) this is the
   * name derived at request time and reserved for creation on verify — it does
   * not exist as a user yet.
   */
  username: string;
  email: string;
  /**
   * #2073: the accounts on a shared address, by username, when the link was
   * requested. Set, the link names no account (`username` is '') and the
   * person chooses one of these when they open it.
   */
  choices?: string[];
  redirect: string;
  expiresAt: number; // Date.now() + ttlMs
  /** True when verifying this token must create the account first (#1026) */
  isNewUser: boolean;
  /**
   * #1022: the requesting browser's opaque state value, or undefined for a
   * token issued before the feature existed. Compared at redemption; see
   * `src/utils/magicLinkDeviceState.ts` for why absence is not a match.
   */
  deviceState?: string;
}

/**
 * What an email link gives, in either role — starting a sign-in or confirming
 * one as a second factor (#1523: one email-link factor). Email is never
 * phishing-resistant and never above AAL1 (SP 800-63B §5.1.3.1).
 */
export const EMAIL_FACTOR = { amr: ['email'], aal: 1 as const };

export interface MagicLinkConfig {
  ttlMs: number;
  mailProvider: MailProvider;
}

export class MagicLinkAuthProvider implements AuthProvider {
  readonly id = 'magic-link';
  readonly displayName = 'Magic Link';
  /** Email is never phishing-resistant and never above AAL1: SP 800-63B §5.1.3.1 bars it as out-of-band (#1523). */
  readonly factor: FactorDescription = { ...EMAIL_FACTOR, primary: true };

  /** token → entry */
  private tokens: Map<string, TokenEntry>;
  /** email → timestamp of last request (rate-limit) */
  private rateLimitMap: Map<string, number>;

  constructor(
    private engine: WikiEngine,
    private config: MagicLinkConfig
  ) {
    this.tokens = new Map();
    this.rateLimitMap = new Map();
  }

  /**
   * Initiate the magic-link flow: look up the user, generate a token, send the email.
   * Silently succeeds if the email is not registered — prevents user enumeration.
   */
  async initiate(context: AuthInitiateContext): Promise<void> {
    try {
      const email = context.email?.trim().toLowerCase();
      if (!email) return;

      // Rate limit: 1 request per email per 60 seconds
      if (this.isRateLimited(email)) {
        logger.debug(`[MagicLinkAuthProvider] Rate limited: an address at ${emailDomain(email)}`);
        return;
      }

      const userManager = this.engine.getManager<UserManager>('UserManager');
      if (!userManager) return;

      // #2073: an address may be shared; the accounts on it that may sign in.
      // #2703: an account whose sign-in links are off for this address is not sent one, nor offered on a shared address.
      const channels = this.engine.getManager<{ mayLinkTo(u: string, a: string): Promise<boolean> }>('ChannelManager');
      const registered = await userManager.getUsersByEmail(email);
      const holders: typeof registered = [];
      for (const h of registered) {
        if (!channels || (await channels.mayLinkTo(h.username, email))) holders.push(h);
      }
      const active = holders.filter((u) => u.isActive !== false);
      const choices = active.length > 1 ? active.map((u) => u.username) : undefined;
      const user = choices ? undefined : holders.length === 1 ? holders[0] : active[0];
      if (!user && !choices && (registered.length > 0 || !this.isAutoProvisionEnabled())) {
        // Silent — do not reveal whether email is registered
        logger.debug(`[MagicLinkAuthProvider] No user for an address at ${emailDomain(email)} (silent)`);
        return;
      }

      // #1026: with auto-provision on, an unknown email still gets a link — but
      // the account is NOT created here. It is created when the link is
      // verified, so an address nobody controls never becomes an account and a
      // spray of requests at other people's addresses leaves nothing behind.
      // The caller-visible response is identical either way, which is what
      // keeps the anti-enumeration property intact.
      const isNewUser = !user && !choices;
      const username = choices
        ? ''
        : user
          ? user.username
          : await deriveUsername(email, userManager);

      const token = crypto.randomBytes(32).toString('hex');
      const expiresAt = Date.now() + this.config.ttlMs;

      this.tokens.set(token, {
        username,
        email,
        ...(choices ? { choices } : {}),
        redirect: context.redirect || '/',
        expiresAt,
        isNewUser,
        // #1022: undefined when the caller did not supply one, which reads as
        // 'unknown' at redemption rather than as a mismatch.
        deviceState: context.deviceState
      });

      this.rateLimitMap.set(email, Date.now());

      // #642 Iteration 3: derive baseUrl from canonical config at runtime.
      // AuthManager.initialize() already refused to register this provider
      // unless ngdpbase.application.base-url is explicit, so getBaseURL()
      // here always returns the operator-configured value.
      const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
      const baseUrl = (configManager?.getBaseURL() ?? '').replace(/\/$/, '');
      const verifyUrl = `${baseUrl}/auth/magic-link/verify?token=${token}`;
      const ttlMinutes = Math.round(this.config.ttlMs / 60_000);

      // #1916: a failed send is reported once, by EmailManager (the mail
      // provider here); logging its error again would repeat it.
      const sent = await this.config.mailProvider.send({
        to: email,
        subject: 'Your login link',
        text: [
          'Click the link below to log in.',
          '',
          verifyUrl,
          '',
          `This link expires in ${ttlMinutes} minutes and can only be used once.`,
          '',
          'If you did not request this link, you can ignore this email.'
        ].join('\n'),
        html: [
          '<p>Click the link below to log in.</p>',
          `<p><a href="${verifyUrl}">${verifyUrl}</a></p>`,
          `<p>This link expires in ${ttlMinutes} minutes and can only be used once.</p>`,
          '<p>If you did not request this link, you can ignore this email.</p>'
        ].join('\n')
      }).then(() => true, () => false);
      if (!sent) return;

      this.cleanupExpired();
      logger.info(
        `[MagicLinkAuthProvider] Link sent to an address at ${emailDomain(email)} ` +
        (choices ? `for ${choices.length} accounts sharing it (the person chooses one)` : user ? `for user ${user.username}` : '(new account — provisioned on verify)')
      );
    } catch (err) {
      logger.error(`[MagicLinkAuthProvider] Error in initiate: ${errorForLog(err)}`);
    }
  }

  /**
   * Verify a token. Returns AuthResult on success, null if invalid or expired.
   * Does NOT consume the token — call consumeToken() after the session is created.
   */
  async verify(credentials: AuthVerifyCredentials): Promise<AuthResult | null> {
    const { token } = credentials;
    if (!token) return null;

    const entry = this.liveEntry(token);
    if (!entry) return null;
    if (!entry.choices) return { username: entry.username };

    // #2073: a shared address — the account chosen must be one the link offered, still hold the address, and still be on.
    const account = credentials.account;
    if (!account || !entry.choices.includes(account)) return null;
    const holders = await this.engine.getManager<UserManager>('UserManager')?.getUsersByEmail(entry.email) ?? [];
    return holders.some((u) => u.username === account && u.isActive !== false) ? { username: account } : null;
  }

  /**
   * The accounts a link to a shared address offers (#2073), by username, or
   * null for a link to one account (or an unknown or expired one). Read
   * without consuming, so the page asking which account can be shown.
   */
  accountChoices(token: string): string[] | null {
    return this.liveEntry(token)?.choices ?? null;
  }

  /**
   * #2708: the account a live link to an address with no account would create
   * on the POST, or null. Proposed only: `provisionIfNew` derives the name
   * again. Read without consuming or creating, so the GET can show it.
   */
  pendingNewAccount(token: string): string | null {
    const entry = this.liveEntry(token);
    return entry?.isNewUser ? entry.username : null;
  }

  private liveEntry(token: string): TokenEntry | null {
    const entry = this.tokens.get(token);
    if (!entry) return null;
    if (Date.now() > entry.expiresAt) {
      this.tokens.delete(token);
      return null;
    }
    return entry;
  }

  /**
   * Delete the token and report whether THIS caller was the one that did.
   *
   * #1021: the return value is the single-use gate, not a courtesy. The route
   * used to verify, then consume, with an `await` between the two — so two
   * POSTs carrying the same token (a double-clicked confirmation button, a
   * client retry, a prefetch racing the real submit) could both clear
   * verification before either consumed, and both would then establish a
   * session. #1019's CSRF-protected POST does not close that: both submits
   * come from the same session with the same valid token.
   *
   * `Map.delete` returns true only for the call that found an entry, and it is
   * synchronous so it cannot interleave. Exactly one caller can ever see true,
   * which makes consumption — not verification — the thing a session is gated
   * on.
   */
  consumeToken(token: string): boolean {
    return this.tokens.delete(token);
  }

  /**
   * The requesting browser's state value for this token (#1022), or null.
   *
   * Must be read BEFORE consumeToken(), which deletes the entry — same
   * constraint as getFlowRedirect below, and for the same reason.
   */
  getDeviceState(token: string): string | null {
    return this.tokens.get(token)?.deviceState ?? null;
  }

  /**
   * Where the user was headed before the link was issued (#1049).
   *
   * Named for the capability rather than the mechanism: GoogleOIDCProvider
   * answers the same question keyed by a state nonce, and the two used to be
   * `getTokenRedirect` / `getStateRedirect`, which is why AuthManager needed a
   * method per provider to ask it.
   *
   * Must be read BEFORE consumeToken(), which deletes the entry.
   */
  getFlowRedirect(token: string): string {
    return this.tokens.get(token)?.redirect || '/';
  }

  /**
   * Create the account behind a new-user token (#1026).
   *
   * Called from the POST that completes sign-in, never from the GET — so a mail
   * scanner pre-fetching the link cannot bring an account into existence, for
   * the same reason it cannot consume the token (#1019).
   *
   * The account is created with `isExternal: true`, which stores an empty
   * password hash. `UserManager.verifyPassword` refuses an empty stored hash
   * outright (#1042), so these accounts cannot be logged into with a password
   * by any input — magic link is structurally their only way in.
   *
   * Idempotent: a token whose account already exists is a no-op, so a double
   * submit cannot fail the second time.
   *
   * @returns true if the token is usable (existing user, or newly created)
   */
  async provisionIfNew(token: string): Promise<boolean> {
    const entry = this.tokens.get(token);
    if (!entry) return false;
    if (!entry.isNewUser) return true;

    const userManager = this.engine.getManager<UserManager>('UserManager');
    if (!userManager) return false;

    // Re-check: the name was derived when the link was requested and something
    // else may have claimed it since. #2073: accounts made for the address
    // meanwhile are not guessed between; the link is refused instead.
    const existing = await userManager.getUsersByEmail(entry.email);
    if (existing.length > 1) return false;
    if (existing.length === 1) {
      entry.username = existing[0].username;
      entry.isNewUser = false;
      return true;
    }

    const username = await deriveUsername(entry.email, userManager);
    const role = this.resolveDefaultRole();

    let created: { username: string };
    try {
      created = await userManager.createUser({
        username,
        email: entry.email,
        displayName: username,
        password: '',
        roles: [role],
        isExternal: true,
        isActive: true
      }, jobContextFromRequestWithReason({ username: systemPrincipalOf(this.engine) }, 'provisioned by magic-link')); // #1204: provisioned, not registered; #1179: the system principal acts, the reason names the provider
    } catch (err) {
      logger.error(`[MagicLinkAuthProvider] Failed to provision an account for an address at ${emailDomain(entry.email)}: ${errorForLog(err)}`);
      return false;
    }

    entry.username = created.username; // #1882: the account as stored
    entry.isNewUser = false;
    logger.info(`[MagicLinkAuthProvider] Provisioned new user: ${username} (an address at ${emailDomain(entry.email)}) role=${role}`);
    return true;
  }

  /** Whether an unknown email may create an account by verifying a link (#1026). */
  private isAutoProvisionEnabled(): boolean {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');

    // `ngdpbase.application.registration` is the master override — when self-
    // registration is off, no path may create an account, exactly as
    // GoogleOIDCProvider treats it. The provider toggle sits below it.
    const allowReg = (configManager?.getProperty?.(
      'ngdpbase.application.registration',
      true
    ) as boolean | undefined) ?? true;
    if (!allowReg) return false;

    return (configManager?.getProperty?.(
      'ngdpbase.auth.magic-link.auto-provision',
      false
    ) as boolean | undefined) ?? false;
  }

  /**
   * Role for auto-provisioned users. An unknown role name falls back to
   * `reader` with a warning — a typo should degrade to read-only, not throw
   * mid-signup or silently mint a more privileged account than intended.
   */
  private resolveDefaultRole(): string {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    const configured = (configManager?.getProperty?.(
      'ngdpbase.auth.magic-link.registration.default-role',
      'reader'
    ) as string | undefined) ?? 'reader';

    if (configured === 'reader') return 'reader';

    const declared = configManager?.getProperty?.('ngdpbase.roles.definitions', {}) as Record<string, unknown> | undefined;
    if (!Object.hasOwn(declared ?? {}, configured)) {
      logger.warn(
        `[MagicLinkAuthProvider] Unknown role "${configured}" in ` +
        'ngdpbase.auth.magic-link.registration.default-role — falling back to "reader"'
      );
      return 'reader';
    }

    return configured;
  }

  private isRateLimited(email: string): boolean {
    const last = this.rateLimitMap.get(email);
    if (!last) return false;
    return Date.now() - last < 60_000;
  }

  private cleanupExpired(): void {
    const now = Date.now();
    for (const [token, entry] of this.tokens) {
      if (now > entry.expiresAt) this.tokens.delete(token);
    }
  }

  /** Exposed for testing */
  getTokenCount(): number {
    return this.tokens.size;
  }
}
