/**
 * ChannelManager — where messages to a person go, and their addresses (#2663,
 * slice 2 of #2629; design: docs/planning/channel-preferences-design.md).
 *
 * - __The registry.__ A channel is a provider (`src/channels/`); email and
 *   in-app are registered at start.
 * - __Addresses.__ A verified address is a credentials row (`email` today),
 *   written by `AuthManager.addChannelAddress` once the person confirms the
 *   link sent to it. `sendVerification` is the only function here that takes
 *   an address a person typed; `send` takes a row id, so nothing but the
 *   verification message reaches an address that has no row.
 * - __The preference file.__ Which address the person prefers for sign-in
 *   links, in `ngdpbase.channels.storagedir`, owner-only, bound to the
 *   account's creation time.
 *
 * Pending verifications and throttle counters are in memory, as the email
 * enrolment tokens are: a restart drops them and the person asks again.
 * Logs name only an email's domain; audit events never name an address.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import BaseManager, { type BackupFolder } from './BaseManager.js';
import logger from '../utils/logger.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type { PluginFormatters } from './PluginManager.js';
import { actorOf, type ActorContext } from '../context/ActorContext.js';
import { recordAuditEvent, type AuditEventSink, type AuditEvent } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { emailDomain } from '../utils/emailForLog.js';
import { CHANNEL_NOTICE_CONSENT_SCOPE, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, type ConsentScope, type ConsentSeen } from '../types/Consent.js';
import { systemContext } from '../context/bootActions.js';
import { DELIVERY_METHODS, type DeliveryMethod, type Person } from '../types/Person.js';
import type { PostalAddress } from '../types/Organization.js';
import { postalAddressOf, recordEmailOf } from '../utils/deliveryAddress.js';
import { ConsentRefusedError } from './ConsentManager.js';
import EmailChannel from '../channels/EmailChannel.js';
import InAppChannel from '../channels/InAppChannel.js';
import { EMAIL_FACTOR_LABEL, type AddressRef, type ChannelProvider, type OutboundMessage, type Purpose, type SendResult } from '../channels/types.js';
import { ensureSecretDir, secretDirMode, secretFileMode, shareWithGroup } from '../utils/secretFileMode.js';
import { markSubject } from '../context/coreMint.js';

const STORAGE_KEY = 'ngdpbase.channels.storagedir';
/** The marker's name in the folder of preference files, so never an account's. */
const CUTOVER = 'cutover';
/** The marker of the one-time backfill of #2721, beside the cutover's. */
const ENROL_BACKFILL = 'enrol-backfill';
const VERIFY_TTL_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/**
 * One plain mailbox, `local@domain`. Display names, groups, comments, lists
 * and bracketed hosts are refused: a mail relay delivers those to the address
 * inside them, which would get past the per-destination limit and the check
 * that one address belongs to one account.
 */
const EMAIL_PATTERN = /^[^\s@<>()[\]"',;:\\]+@[^\s@<>()[\]"',;:\\]+\.[^\s@<>()[\]"',;:\\]+$/;

/** The only answer to an address that cannot be added: it never says who holds it. */
export const ADDRESS_REFUSED = 'This address cannot be used. Use another.';

/** Withdrawing sign-in links from the account's last way in (R14). */
export const LAST_WAY_IN = 'This is the last way into the account; add another before turning it off.';

/**
 * A sign-in or delivery choice that was refused, for a reason the person can act on (#2494).
 * `message` is written for the person, so a route may show it as it is.
 */
export class ChannelRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChannelRefused';
  }
}

export type VerificationOutcome = 'sent' | 'invalid' | 'unavailable' | 'throttled' | 'failed' | 'refused';
/** `on-carried-over`: a sign-in address from before the cutover, on until the person confirms or withdraws it (R20, D4). */
export type AddressState = 'off' | 'waiting' | 'on' | 'on-carried-over';

/** What the "How we reach you" section on /profile shows; never a token. */
export interface ChannelSection {
  /** In-app notices: always on, no switch (R9). */
  inApp: true;
  /** The offered channels an address can be added to. */
  addable: Array<{ id: string; label: string }>;
  rows: Array<{ id: string; channel: string; label: string; address: string; createdAt: string; states: Record<Purpose, AddressState> }>;
  /** Addresses typed whose link is not confirmed yet. */
  waiting: Array<{ channel: string; label: string; address: string }>;
  /** The account's own email, carried over for sign-in links, while it has no row (Open question 2). */
  account: { address: string; states: Record<Purpose, AddressState> } | null;
  /** The sign-in link wording a Confirm accepts, or null when there is none to accept. */
  signInConsent: { id: string; version: string; title: string } | null;
  /** The notice wording turning notices on accepts, or null. */
  noticeConsent: { id: string; version: string; title: string } | null;
  /** The row the person prefers for sign-in links (D2), or null. */
  signInChannel: string | null;
  /** How the person wants a document delivered (#1969): their choice, and where each method would go. Null when it cannot be read. */
  delivery: { chosen: DeliveryMethod[]; email: string | null; postalAddress: string | null } | null;
}

/** The person's identity record, read and written under IdentityManager's door (#1969). */
interface IdentityStore {
  getByIdentifier(ctx: ActorContext, identifier: string): Promise<Person | null>;
  update(ctx: ActorContext, id: string, patch: { delivery: DeliveryMethod[] }): Promise<Person | null>;
}

/** The document a request or notice is about: its title and a link to it. */
export interface DeliveryDocument { title: string; link: string }

/** NotificationManager's way to tell the holders of a role (#1969). */
interface RoleNotifier {
  notifyRoleHolders(roleName: string, input: { title?: string; message?: string; level?: 'info' | 'warning' | 'error' | 'success' }): Promise<string | null>;
}

/** Where a document for one person goes (#1969). */
export interface DeliveryResolution {
  /** The methods to use now. Empty when there is nothing to deliver to. */
  methods: DeliveryMethod[];
  /** `chosen`: the person's choice; `default`: nothing chosen; `fallback`: the choice could not be met, so the other method; `none`: no address at all. */
  source: 'chosen' | 'default' | 'fallback' | 'none';
  /** The email address to send to, or null when there is none on file. */
  email: string | null;
  /** The postal address to post to, or null when there is none on file. */
  postalAddress: PostalAddress | null;
  /** Methods the person chose whose address is no longer on file. */
  missing: DeliveryMethod[];
}

/** A verified address row as AuthManager returns it. */
interface AddressRow { id: string; username: string; kind: string; subject: string; createdAt?: string; label?: string }

interface AddressStore {
  /** Write a verified address row; null when the address cannot be added (another account holds it). */
  addChannelAddress(ctx: ActorContext, username: string, kind: 'email' | 'sms', subject: string): Promise<string | null>;
  undoChannelAddress?(ctx: ActorContext, username: string, id: string): Promise<boolean>;
  channelAddress(id: string): AddressRow | null;
  listCredentials(ctx: ActorContext, username: string): Promise<Array<{ id: string; kind: string; subject: string; createdAt: string }>>;
  channelAddressCount?(): number;
  /** Every `email` row, for the count in `signInLinkGap` (#2723). */
  allChannelEmailRows?(): AddressRow[];
  /** The person's own address rows of one kind, oldest first. */
  channelRows?(username: string, kind: 'email' | 'sms'): AddressRow[];
  accountEmailLink?(username: string): Promise<string | null>;
  keepsWayInWithout?(username: string, exceptId: string | null): Promise<boolean>;
}

interface ConsentReader {
  keepsRecords?(): boolean;
  documents?(scope: ConsentScope): Promise<Array<{ id: string; version: string; title?: string }>>;
  pendingFor?(username: string, scope: ConsentScope, subject?: string): Promise<unknown[]>;
  hasRecordAbout?(username: string, scope: ConsentScope, subject: string): Promise<boolean>;
  standsAbout?(username: string, scope: ConsentScope, subject: string): Promise<boolean>;
  accept?(ctx: ActorContext, scope: ConsentScope, seen: ConsentSeen[], how: string, subject?: string): Promise<unknown[]>;
  withdrawOwn?(ctx: ActorContext, scope: ConsentScope, subject: string, how: string): Promise<unknown[]>;
  recordEnrolmentConsent?(ctx: ActorContext, username: string, scope: ConsentScope, subject: string, how: string): Promise<unknown[]>;
}

/** What an account's `credential-add` entries say, by credential id (AuditManager.credentialAddEntries). */
type AddEntries = Map<string, { label: string | null; how: string | null }>;

/** How far back the audit log reaches (AuditManager.credentialAddWindow, #2736). */
interface AuditWindow { truncated: boolean; oldestTimestamp: string | null }

/** What one pass over the rows shares: each account's entries, and the log's window, each read once. */
interface BackfillScans {
  entries: Map<string, Promise<AddEntries>>;
  window: Promise<AuditWindow> | null;
}

/** How a row with no consent record reads: a second factor, a notice address, or not told apart; `factor-unresolved` is a factor by its label only, its entry being out of the log's reach. */
type RowKind = 'factor' | 'factor-unresolved' | 'notice' | 'unresolved';

interface PendingVerification { username: string; channel: string; address: string; expiresAt: number }

interface PreferenceFile { account: string | null; signInChannel: string | null; updatedAt: string; [field: string]: unknown }

const SCOPE_OF: Record<Purpose, ConsentScope> = {
  'signin-link': CHANNEL_SIGNIN_LINK_CONSENT_SCOPE,
  notice: CHANNEL_NOTICE_CONSENT_SCOPE
};

/** A person's name for a notice: their name, else their account name; never a contact id. */
function personName(person: Pick<Person, 'name' | 'identifier'>): string {
  return (typeof person.name === 'string' && person.name.trim()) || (person.identifier.startsWith('person:') ? 'a contact' : person.identifier);
}

/** A postal address on one line. */
function addressLine(a: PostalAddress): string {
  return [a.streetAddress, a.addressLocality, [a.addressRegion, a.postalCode].filter(Boolean).join(' '), a.addressCountry].filter((x) => typeof x === 'string' && x.trim() !== '').join(', ');
}

/** The delivery methods on an identity record, in the order they are kept; anything else in the list is ignored. */
function deliveryOf(person: Pick<Person, 'delivery'> | null | undefined): DeliveryMethod[] {
  const saved = Array.isArray(person?.delivery) ? person.delivery : [];
  return DELIVERY_METHODS.filter((m) => saved.includes(m));
}

/** A token, a share link or someone acting for the person: never the person themselves. */
function delegated(ctx: ActorContext): boolean {
  return Boolean(ctx.viaToken || ctx.viaShare || ctx.viaProxy);
}

/** The context for something the site does for an account with nobody signed in. */
function systemOf(username: string): ActorContext {
  return markSubject({ username, isAuthenticated: false, roles: [] });
}

/** Never the address: an email's domain only. */
function forLog(address: string): string {
  return `an address at ${emailDomain(address)}`;
}

class ChannelManager extends BaseManager {
  readonly description = 'Where messages to a person go: channels, verified addresses and the sign-in preference (#2629)';

  private readonly channels = new Map<string, ChannelProvider>();
  private readonly pending = new Map<string, PendingVerification>();
  /** `username|channel` and `dest:<hash>` → send times, newest last. */
  private readonly sends = new Map<string, number[]>();
  private storageDir: string | null = null;
  /** When the feature first ran: rows written before it are carried over (R20). */
  private cutoverAt: string | null = null;

  constructor(engine: WikiEngine) {
    super(engine);
  }

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    this.storageDir = this.configuredStorageDir();
    this.register(new EmailChannel(
      () => this.engine.getManager<{ isEnabled?(): boolean; send(m: { to: string; subject: string; text: string; html?: string }): Promise<void> }>('EmailManager') ?? null,
      () => this.setting<unknown>('ngdpbase.channels.email.enabled', true) !== false
    ));
    this.register(new InAppChannel());
    this.secureStorageDir();
    await this.runCutover();
    await this.backfillEnrolledFactors();
    logger.info(`📨 ChannelManager initialized (${this.list().map((c) => c.id).join(', ')})`);
  }

  /**
   * Set the channels folder's mode at start, as `FileConsentProvider` does for
   * its folder (#2749): an existing one follows the shared-group setting now
   * instead of at the next write (#2751). A failure is a warning: the writes
   * after it set the mode again and report their own errors.
   */
  private secureStorageDir(): void {
    if (!this.storageDir) return;
    try {
      const warning = ensureSecretDir(this.storageDir);
      if (warning) logger.warn(`[ChannelManager] ${warning}`);
    } catch (err) {
      logger.warn(`[ChannelManager] could not set the mode of ${this.storageDir}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private configuredStorageDir(): string | null {
    return this.engine.getManager<ConfigurationManager>('ConfigurationManager')
      ?.getResolvedDataPath(STORAGE_KEY, './data/channels') ?? null;
  }

  /** The preference files are in the backup; a backup from before #2629 has none, so it is optional. */
  override backupFolders(): BackupFolder[] {
    return [{ part: 'channels', folder: this.storageDir ?? this.configuredStorageDir(), optional: true }];
  }

  /**
   * Read the instance's cutover marker, or write it at the first start and
   * record `channel-migrate` with the count of address rows carried over. A
   * restore without the `channels` part has no marker and runs again. With no
   * folder to keep it in, the cutover is this start, so nobody's existing
   * address stops counting.
   */
  private async runCutover(): Promise<void> {
    const file = this.storageDir ? path.join(this.storageDir, `${CUTOVER}.json`) : null;
    if (file) {
      try {
        const saved = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { at?: unknown };
        if (typeof saved.at === 'string' && !Number.isNaN(Date.parse(saved.at))) {
          this.cutoverAt = saved.at;
          return;
        }
      } catch {
        // No marker yet: the first start, or a restore without the channels part.
      }
    }
    const at = new Date().toISOString();
    this.cutoverAt = at;
    if (!file) {
      logger.warn('[ChannelManager] no channels folder: the cutover is this start and is not kept');
      return;
    }
    try {
      await this.writeOwnerOnly(file, { at });
    } catch (err) {
      logger.warn(`[ChannelManager] could not write the cutover marker; it is this start until it can be: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const count = this.addressStore()?.channelAddressCount?.() ?? 0;
    logger.info(`[ChannelManager] cutover at ${at}: ${count} address row(s) carried over for sign-in links`);
    await this.audit(systemContext(this.engine, 'channel cutover (#2663)'), AUDIT_EVENT.CHANNEL_MIGRATE, 'success', { count, at });
  }

  /** The instant the feature first ran on this instance. */
  cutover(): string | null {
    return this.cutoverAt;
  }

  /**
   * Once per instance (#2721): an `email` second factor enrolled in v5.52.0 or
   * v5.52.1 has no `channel-signin-link` record, which `stateOf` reads as off,
   * so a password alone signed in. Record the `second-factor-enrol` consent
   * `recordSignInConsent` writes today for each row made at or after the
   * cutover that the person enrolled as a second factor and that no record
   * is about; rows added for notices stay off. `stateOf` is not changed: a
   * missing record is still never consent. Marked by `enrol-backfill.json`,
   * written only once every row is done, so a failed run is tried again at
   * the next start. One `channel-migrate` event holds the count, never a name.
   *
   * #2736: a row whose account was inactive or gone is not done. The marker
   * lists the ids of those rows (`skippedIds`, never a name) and each later
   * start tries just them again: an id leaves the list once its row is
   * recorded, has a record, is gone or turns out to be a notice row, and stays
   * while the account is still inactive or the try failed. A marker with no
   * list is read as empty. An account reactivated while the process runs is
   * picked up at its next start, not before.
   */
  private async backfillEnrolledFactors(): Promise<void> {
    const file = this.storageDir ? path.join(this.storageDir, `${ENROL_BACKFILL}.json`) : null;
    if (!file || !this.cutoverAt) return;
    let retry: { at: string; count: number; ids: Set<string> } | null = null;
    try {
      await fs.promises.access(file);
      retry = await this.readBackfillMarker(file);
      if (retry.ids.size === 0) return;
    } catch {
      // No marker yet: the first start since the fix.
    }
    const rows = this.addressStore()?.allChannelEmailRows?.();
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    const docs = (await consent?.documents?.(CHANNEL_SIGNIN_LINK_CONSENT_SCOPE)) ?? [];
    if (!rows || !consent?.keepsRecords?.() || !consent.hasRecordAbout || !consent.recordEnrolmentConsent || docs.length === 0) {
      logger.warn('[ChannelManager] cannot read the address rows or record consent yet: the email second factors are checked at the next start');
      return;
    }
    const ctx = systemContext(this.engine, 'record the sign-in consent of email second factors enrolled before #2720 (#2721)');
    let count = 0;
    let failed = 0;
    let unresolved = 0;
    let recordedUnresolved = 0;
    const skippedIds: string[] = [];
    const scans: BackfillScans = { entries: new Map(), window: null };
    for (const row of rows) {
      if (this.beforeCutover(row.createdAt)) continue;
      if (retry && !retry.ids.has(row.id)) continue;
      try {
        if (await consent.hasRecordAbout(row.username, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, row.id)) continue;
        const kind = await this.enrolledAsFactor(ctx, row, scans);
        if (kind === 'unresolved' || kind === 'factor-unresolved') unresolved++;
        if (kind === 'notice' || kind === 'unresolved') continue;
        if ((await consent.recordEnrolmentConsent(ctx, row.username, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, row.id, 'second-factor-enrol')).length > 0) {
          count++;
          if (kind === 'factor-unresolved') recordedUnresolved++;
        }
      } catch (err) {
        // An inactive or missing account takes no consent and will not sign in: not a failure, or one suspended account would re-run this at every start. Its row id is kept for the next start.
        if (err instanceof ConsentRefusedError && err.reason === 'no-active-account') {
          skippedIds.push(row.id);
          continue;
        }
        failed++;
        if (retry) skippedIds.push(row.id);
        logger.warn(`[ChannelManager] could not record the sign-in consent of an email second factor: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const skipped = skippedIds.length;
    if (retry) {
      await this.finishBackfillRetry(file, ctx, retry, { count, failed, skipped, unresolved, skippedIds });
      return;
    }
    if (failed > 0) {
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_MIGRATE, 'failure', { count, failed, skipped, unresolved, what: 'second-factor-backfill' });
      return;
    }
    const at = new Date().toISOString();
    try {
      await this.writeOwnerOnly(file, { at, count, skippedIds });
    } catch (err) {
      logger.warn(`[ChannelManager] could not write the backfill marker; it runs again at the next start: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    logger.info(`[ChannelManager] ${count} email second factor(s) recorded as sign-in links (#2721)`);
    if (unresolved > 0) logger.warn(this.unresolvedWarning(unresolved, recordedUnresolved));
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_MIGRATE, 'success', { count, skipped, unresolved, at, what: 'second-factor-backfill' });
  }

  /** The marker's `at`, `count` and the row ids still to try. Anything but a list of text is an empty list; an unreadable marker is too, so a damaged file does not hold up the start. */
  private async readBackfillMarker(file: string): Promise<{ at: string; count: number; ids: Set<string> }> {
    try {
      const body = JSON.parse(await fs.promises.readFile(file, 'utf8')) as { at?: unknown; count?: unknown; skippedIds?: unknown };
      const ids = Array.isArray(body.skippedIds) && body.skippedIds.every((id) => typeof id === 'string') ? body.skippedIds : [];
      return { at: typeof body.at === 'string' ? body.at : new Date().toISOString(), count: typeof body.count === 'number' ? body.count : 0, ids: new Set(ids) };
    } catch (err) {
      logger.warn(`[ChannelManager] could not read the backfill marker, so no skipped account is tried again: ${err instanceof Error ? err.message : String(err)}`);
      return { at: new Date().toISOString(), count: 0, ids: new Set() };
    }
  }

  /**
   * After a retry of the skipped rows: rewrite the marker with the ids that
   * remain, and say so in one event only when the pass recorded a row or
   * failed, so an account that stays suspended is silent at each start.
   */
  private async finishBackfillRetry(
    file: string,
    ctx: ActorContext,
    marker: { at: string; count: number; ids: Set<string> },
    done: { count: number; failed: number; skipped: number; unresolved: number; skippedIds: string[] }
  ): Promise<void> {
    const changed = done.skippedIds.length !== marker.ids.size || done.skippedIds.some((id) => !marker.ids.has(id));
    if (changed) {
      try {
        await this.writeOwnerOnly(file, { at: marker.at, count: marker.count + done.count, skippedIds: done.skippedIds });
      } catch (err) {
        logger.warn(`[ChannelManager] could not update the backfill marker; the skipped rows are tried again at the next start: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (done.count === 0 && done.failed === 0 && !changed) return;
    if (done.count > 0) logger.info(`[ChannelManager] ${done.count} email second factor(s) of reactivated accounts recorded as sign-in links (#2736)`);
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_MIGRATE, done.failed > 0 ? 'failure' : 'success', {
      count: done.count, ...(done.failed > 0 ? { failed: done.failed } : {}), skipped: done.skipped, unresolved: done.unresolved, retry: true, what: 'second-factor-backfill'
    });
  }

  private unresolvedWarning(unresolved: number, recorded: number): string {
    return `[ChannelManager] ${unresolved} email row(s) have no credential-add entry the audit log still holds, so the row label decided: ${recorded} with the second-factor label were recorded, ${unresolved - recorded} renamed ones were not (#2721, #2736)`;
  }

  /**
   * Whether the person enrolled this row as a second factor. The row's label is
   * the person's to edit (`renameCredential`), so the `credential-add` entry
   * decides when one is found: the factor label, added some way other than
   * `channel-verify` (the notice route). Only when no entry can be found is the
   * row's label read, and then the row is `unresolved` when the log cannot
   * have held its entry (#2736: the log is truncated, or the row is older than
   * the oldest record it holds). Such a row with the factor label is
   * `factor-unresolved`: recorded, since a missing record means a password
   * alone signs in, and still counted. Inside the window the factor label is
   * a factor (the entry was never written), any other label is `unresolved`,
   * not guessed. `scans` holds one search of the log per account and one read
   * of its window for the caller's whole pass, a failed one included. A search
   * that fails throws: the caller counts it failed, never "not a factor".
   */
  private async enrolledAsFactor(ctx: ActorContext, row: AddressRow, scans: BackfillScans): Promise<RowKind> {
    let scan = scans.entries.get(row.username);
    if (!scan) {
      const audit = this.engine.getManager<{ credentialAddEntries?(c: ActorContext, username: string): Promise<AddEntries> }>('AuditManager');
      scan = audit?.credentialAddEntries
        ? audit.credentialAddEntries(ctx, row.username)
        : Promise.reject(new Error('the audit log cannot be searched for the credential-add entry'));
      scans.entries.set(row.username, scan);
    }
    const entry = (await scan).get(row.id);
    if (entry) return entry.label === EMAIL_FACTOR_LABEL && entry.how !== 'channel-verify' ? 'factor' : 'notice';
    if (await this.outsideAuditWindow(ctx, row, scans)) return row.label === EMAIL_FACTOR_LABEL ? 'factor-unresolved' : 'unresolved';
    return row.label === EMAIL_FACTOR_LABEL ? 'factor' : 'unresolved';
  }

  /**
   * Whether the log cannot hold this row's entry (#2736): it is truncated (no
   * readable record, or a file that could not be read), or the row is older
   * than the oldest record it holds. A log with no window to read counts as
   * truncated, and one that cannot be read throws.
   */
  private async outsideAuditWindow(ctx: ActorContext, row: AddressRow, scans: BackfillScans): Promise<boolean> {
    if (!scans.window) {
      const audit = this.engine.getManager<{ credentialAddWindow?(c: ActorContext): Promise<AuditWindow> }>('AuditManager');
      scans.window = audit?.credentialAddWindow ? audit.credentialAddWindow(ctx) : Promise.resolve({ truncated: true, oldestTimestamp: null });
    }
    const window = await scans.window;
    if (window.truncated) return true;
    if (window.oldestTimestamp === null) return false;
    const created = row.createdAt ? Date.parse(row.createdAt) : NaN;
    const oldest = Date.parse(window.oldestTimestamp);
    return Number.isNaN(created) || Number.isNaN(oldest) || created < oldest;
  }

  private async writeOwnerOnly(file: string, body: unknown): Promise<void> {
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: secretDirMode() });
    await fs.promises.chmod(path.dirname(file), secretDirMode());
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: secretFileMode() });
    shareWithGroup(tmp, 'file');
    await fs.promises.rename(tmp, file);
  }

  private setting<T>(key: string, fallback: T): T {
    const cm = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    return (cm?.getProperty(key, fallback) ?? fallback) as T;
  }

  register(provider: ChannelProvider): void {
    this.channels.set(provider.id, provider);
  }

  get(id: string): ChannelProvider | null {
    return this.channels.get(id) ?? null;
  }

  list(): ChannelProvider[] {
    return [...this.channels.values()];
  }

  // ── Verifying an address ───────────────────────────────────────────────

  /**
   * Send the one verification message to an address the person typed. The
   * only function that takes a raw address. A second request for the same
   * address replaces the first token.
   */
  async sendVerification(ctx: ActorContext, channelId: string, rawAddress: string): Promise<VerificationOutcome> {
    const username = ctx.username;
    // Where a sign-in link may go is the person's own choice, as the preference is.
    if (delegated(ctx)) {
      logger.warn(`[ChannelManager] verification for ${username} on ${channelId} refused: not the person themselves`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: channelId, why: 'delegated' });
      return 'refused';
    }
    const channel = this.get(channelId);
    const address = typeof rawAddress === 'string' ? rawAddress.trim().toLowerCase() : '';
    if (!channel || channel.addressKind !== 'email' || !channel.credentialKind || !EMAIL_PATTERN.test(address)) {
      logger.info(`[ChannelManager] verification for ${username} on ${channelId} refused: not an address that channel takes`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: channelId, why: 'invalid' });
      return 'invalid';
    }
    if (!channel.state().offered) {
      logger.info(`[ChannelManager] verification for ${username} on ${channelId} refused: the channel is not offered`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: channelId, why: 'unavailable' });
      return 'unavailable';
    }
    if (this.throttled(username, channelId, address)) {
      logger.info(`[ChannelManager] verification for ${username} on ${channelId} throttled`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_THROTTLE, 'failure', { channel: channelId, kind: 'verification' });
      return 'throttled';
    }
    this.sweep();
    for (const [t, p] of this.pending) if (p.username === username && p.channel === channelId && p.address === address) this.pending.delete(t);
    const token = randomBytes(32).toString('base64url');
    this.pending.set(token, { username, channel: channelId, address, expiresAt: Date.now() + VERIFY_TTL_MS });
    this.count(username, channelId, address);
    const base = (this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getBaseURL() ?? '').replace(/\/$/, '');
    const url = `${base}/profile/channels/verify?t=${token}`;
    // R17: every off-site message names the site.
    const site = this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getApplicationName() || 'ngdpbase';
    const formatters = this.engine.getManager<{ formatters?: PluginFormatters }>('PluginManager')?.formatters;
    const result = await channel.send({ id: '', kind: channel.credentialKind, subject: address }, {
      kind: 'verification',
      subject: `Confirm this address for ${site}`,
      text: [`Open this link to confirm this address for messages from ${site}:`, '', url, '', 'It works once, for 30 minutes. If you did not ask for this, ignore it.'].join('\n'),
      // With nothing to escape the site's name the message goes as text only.
      html: formatters ? `<p><a href="${url}">Confirm this address for messages from ${formatters.escapeHtml(site)}</a></p><p>It works once, for 30 minutes. If you did not ask for this, ignore it.</p>` : undefined
    });
    if (!result.ok) {
      this.pending.delete(token);
      logger.warn(`[ChannelManager] verification to ${forLog(address)} for ${username} failed: ${result.reason ?? 'unknown'}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_SENDFAIL, 'failure', { channel: channelId, kind: 'verification' });
      return 'failed';
    }
    logger.info(`[ChannelManager] verification sent to ${forLog(address)} for ${username}`);
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_ADD, 'success', { channel: channelId, kind: 'verification' });
    return 'sent';
  }

  /** What a verification link is for, for the confirm page. Changes nothing. */
  peekVerification(token: string): { channel: string; address: string; username: string } | null {
    const p = this.pending.get(token);
    if (!p || Date.now() > p.expiresAt) return null;
    return { channel: p.channel, address: p.address, username: p.username };
  }

  /** Confirm a verification link, by the signed-in person who asked. Single use. */
  async confirmVerification(ctx: ActorContext, token: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
    const p = this.pending.get(token);
    this.pending.delete(token);
    const channel = p ? this.get(p.channel) : null;
    if (!p || Date.now() > p.expiresAt || p.username !== ctx.username || !channel?.credentialKind || delegated(ctx)) {
      logger.warn(`[ChannelManager] ${ctx.username} presented a verification link that is unknown, expired, used or not theirs`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: p?.channel ?? null, why: delegated(ctx) ? 'delegated' : 'bad-token' });
      return { ok: false, reason: 'This link has expired or was already used. Ask for another.' };
    }
    const store = this.addressStore();
    const id = store ? await store.addChannelAddress(ctx, p.username, channel.credentialKind, p.address) : null;
    if (!id) {
      logger.info(`[ChannelManager] ${p.username} could not add ${forLog(p.address)} on ${p.channel}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: p.channel, why: 'address-refused' });
      return { ok: false, reason: ADDRESS_REFUSED };
    }
    logger.info(`[ChannelManager] ${p.username} verified ${forLog(p.address)} on ${p.channel}`);
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_VERIFY, 'success', { channel: p.channel, address: id });
    return { ok: true, id };
  }

  /**
   * `waiting` for an address typed and not yet confirmed; for a row, `on`
   * with a standing consent at the current wording; for sign-in links,
   * `on-carried-over` for a row accepted under earlier wording and not
   * withdrawn, for an `email` row from before the cutover, and for the
   * account's own email while it signs in by email link; else `off`. A
   * carried-over reading never expires (Open question 2).
   */
  async stateOf(username: string, row: { id?: string; channel?: string; address?: string; account?: boolean }, purpose: Purpose): Promise<AddressState> {
    if (row.account) {
      return purpose === 'signin-link' && (await this.addressStore()?.accountEmailLink?.(username)) ? 'on-carried-over' : 'off';
    }
    if (!row.id) {
      const address = row.address?.trim().toLowerCase();
      const now = Date.now();
      return [...this.pending.values()].some((p) => p.username === username && p.channel === row.channel && p.address === address && now <= p.expiresAt)
        ? 'waiting'
        : 'off';
    }
    if (await this.consented(username, row.id, purpose)) return 'on';
    if (purpose !== 'signin-link') return 'off';
    const found = this.addressStore()?.channelAddress(row.id) ?? null;
    if (!found || found.username !== username) return 'off';
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    // Accepted under earlier wording and not withdrawn: still on, carried over, until the
    // person accepts the new wording or turns it off, so a new version never silently
    // takes away a way in.
    if (await consent?.standsAbout?.(username, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, row.id)) return 'on-carried-over';
    if (found.kind !== 'email' || !this.beforeCutover(found.createdAt)) return 'off';
    // Carried over only while the person has never answered for it: once confirmed or turned off, the record decides.
    const answered = await consent?.hasRecordAbout?.(username, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, row.id);
    return answered ? 'off' : 'on-carried-over';
  }

  /** A standing consent for `purpose` on the row, at the current wording. */
  private async consented(username: string, rowId: string, purpose: Purpose): Promise<boolean> {
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    // pendingFor answers nothing both when all is accepted and when there is
    // no consent folder or no wording, so `on` needs the other two as well.
    if (!consent?.keepsRecords?.()) return false;
    const scope = SCOPE_OF[purpose];
    const docs = await consent.documents?.(scope);
    if (!Array.isArray(docs) || docs.length === 0) return false;
    const pendingDocs = await consent.pendingFor?.(username, scope, rowId);
    return Array.isArray(pendingDocs) && pendingDocs.length === 0;
  }

  private beforeCutover(createdAt: string | undefined): boolean {
    const at = this.cutoverAt ? Date.parse(this.cutoverAt) : NaN;
    const created = createdAt ? Date.parse(createdAt) : NaN;
    return !Number.isNaN(at) && !Number.isNaN(created) && created < at;
  }

  /**
   * Counts only, for checking #2720 on a live instance without reading the
   * owner-only folders (#2723): the `email` rows, those made after the
   * cutover, and of those the ones with no `channel-signin-link` record, which
   * email sign-in now reads as off, and of those the ones added by the
   * second-factor enrolment, which the #2721 backfill records and which read 0
   * after it (a row added for notices has no record until it is turned on).
   * Null when rows or records cannot be read, so a missing store never reads as zero.
   */
  async signInLinkGap(): Promise<{ cutover: string | null; emailRows: number; afterCutover: number; afterCutoverNoRecord: number; afterCutoverFactorNoRecord: number; afterCutoverFactorUnresolved: number } | null> {
    const rows = this.addressStore()?.allChannelEmailRows?.();
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    if (!rows || !consent?.keepsRecords?.() || !consent.hasRecordAbout) return null;
    const after = rows.filter((r) => !this.beforeCutover(r.createdAt));
    const ctx = systemContext(this.engine, 'count email second factors with no sign-in link record (#2721)');
    let noRecord = 0;
    let factorNoRecord = 0;
    let factorUnresolved = 0;
    const scans: BackfillScans = { entries: new Map(), window: null };
    for (const r of after) {
      if (await consent.hasRecordAbout(r.username, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, r.id)) continue;
      noRecord++;
      let kind: RowKind;
      try {
        kind = await this.enrolledAsFactor(ctx, r, scans);
      } catch (err) {
        logger.warn(`[ChannelManager] could not tell second factors from notice addresses: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      }
      if (kind === 'factor' || kind === 'factor-unresolved') factorNoRecord++;
      else if (kind === 'unresolved') factorUnresolved++;
    }
    return { cutover: this.cutoverAt, emailRows: rows.length, afterCutover: after.length, afterCutoverNoRecord: noRecord, afterCutoverFactorNoRecord: factorNoRecord, afterCutoverFactorUnresolved: factorUnresolved };
  }

  /**
   * The person confirms a carried-over sign-in address (D4): a real
   * `channel-signin-link` consent, `how: carried-over-confirm`, after which
   * the derived reading is no longer used. `which` is a row id, or `account`
   * for the account's own email, whose row is written first. `seen` is the
   * wording shown; another version confirms nothing.
   */
  async confirmCarriedOver(ctx: ActorContext, which: string, seen: ConsentSeen[]): Promise<{ ok: true } | { ok: false; reason: string }> {
    const username = ctx.username;
    const refuse = async (why: string, reason = 'This cannot be confirmed now. Reload the page and try again.'): Promise<{ ok: false; reason: string }> => {
      logger.info(`[ChannelManager] ${username} could not confirm a carried-over address: ${why}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why, purpose: 'signin-link' });
      return { ok: false, reason };
    };
    if (delegated(ctx)) return refuse('delegated');
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    if (!consent?.keepsRecords?.() || !consent.accept) return refuse('no-consent-records');
    const docs = (await consent.documents?.(CHANNEL_SIGNIN_LINK_CONSENT_SCOPE)) ?? [];
    if (docs.length === 0 || docs.some((d) => !seen.some((v) => v.id === d.id && v.version === d.version))) {
      return refuse('wording-changed', 'The wording changed while you were reading. Read it again.');
    }
    let id: string;
    if (which === 'account') {
      const store = this.addressStore();
      const address = await store?.accountEmailLink?.(username);
      if (!store || !address) return refuse('not-carried-over');
      const added = await store.addChannelAddress(ctx, username, 'email', address);
      if (!added) return refuse('address-refused', ADDRESS_REFUSED);
      id = added;
    } else {
      if ((await this.stateOf(username, { id: which }, 'signin-link')) !== 'on-carried-over') return refuse('not-carried-over');
      id = which;
    }
    try {
      await consent.accept(ctx, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, seen, 'carried-over-confirm', id);
    } catch (err) {
      // A row with no consent would end the account email's carried-over reading: take it back.
      if (which === 'account') {
        await this.addressStore()?.undoChannelAddress?.(ctx, username, id).catch((undoErr: unknown) => {
          logger.error(`[ChannelManager] ${username}'s account-email row could not be taken back after a failed confirm: ${undoErr instanceof Error ? undoErr.name : 'unknown'}`);
        });
      }
      return refuse('consent-refused', err instanceof Error ? err.message : 'This cannot be confirmed now.');
    }
    logger.info(`[ChannelManager] ${username} confirmed a carried-over sign-in address`);
    return { ok: true };
  }

  /**
   * Whether a sign-in link may be emailed to `address`, the address of
   * `username`'s account, now (#2703, R11). An address the person has a row
   * for needs that row's sign-in links on, confirmed or carried over; one with
   * no row is the account email, carried over while it signs in by email link.
   * A refusal is audited (`channel-refuse`, `signin-link-off`), never shown to
   * whoever asked for the link.
   */
  async mayLinkTo(username: string, address: string): Promise<boolean> {
    const wanted = address.trim().toLowerCase();
    const row = this.addressStore()?.channelRows?.(username, 'email').find((r) => r.subject.toLowerCase() === wanted);
    if (!row) return true;
    const state = await this.stateOf(username, { id: row.id }, 'signin-link');
    if (state === 'on' || state === 'on-carried-over') return true;
    logger.info(`[ChannelManager] no sign-in link for ${username}: sign-in links are off for ${forLog(wanted)}`);
    await this.audit(systemOf(username), AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why: 'signin-link-off', purpose: 'signin-link', address: row.id });
    return false;
  }

  /**
   * Record the person's sign-in consent, at the current wording, for a row
   * they have just enrolled as an email second factor (#2702): the enrolment
   * is their own request, confirmed from the address. False, with nothing
   * recorded, when it cannot be: delegated, not their row, or no wording.
   */
  async recordSignInConsent(ctx: ActorContext, rowId: string): Promise<boolean> {
    const username = ctx.username;
    const refuse = async (why: string): Promise<false> => {
      logger.info(`[ChannelManager] ${username} could not record sign-in consent for a new address: ${why}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why, purpose: 'signin-link', address: rowId });
      return false;
    };
    if (delegated(ctx)) return refuse('delegated');
    const row = this.addressStore()?.channelAddress(rowId) ?? null;
    if (!row || row.username !== username) return refuse('no-address');
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    if (!consent?.keepsRecords?.() || !consent.accept) return refuse('no-consent-records');
    const docs = ((await consent.documents?.(CHANNEL_SIGNIN_LINK_CONSENT_SCOPE)) ?? []).map((d) => ({ id: d.id, version: d.version }));
    if (docs.length === 0) return refuse('no-wording');
    try {
      await consent.accept(ctx, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, docs, 'second-factor-enrol', rowId);
    } catch {
      return refuse('consent-refused');
    }
    return true;
  }

  /**
   * The saved delivery choice of `identifier` and the address each method would use, for the person's own page or an
   * administrator's view of theirs. Null when the identity record cannot be read for `ctx` (IdentityManager's door).
   */
  async deliveryFor(ctx: ActorContext, identifier: string): Promise<ChannelSection['delivery']> {
    try {
      const person = await this.identities()?.getByIdentifier(ctx, identifier);
      if (!person) return null;
      const { email, postalAddress } = await this.addressesOf(person);
      return { chosen: deliveryOf(person), email, postalAddress: postalAddress ? addressLine(postalAddress) : null };
    } catch {
      return null;
    }
  }

  /** The "How we reach you" section for the person `ctx` acts as. */
  async sectionFor(ctx: ActorContext): Promise<ChannelSection> {
    const username = ctx.username;
    const byKind = new Map(this.list().filter((c) => c.credentialKind).map((c) => [c.credentialKind as string, c]));
    const credentials = (await this.addressStore()?.listCredentials(ctx, username)) ?? [];
    const rows: ChannelSection['rows'] = [];
    for (const r of credentials) {
      const channel = byKind.get(r.kind);
      if (!channel) continue;
      const states = {} as Record<Purpose, AddressState>;
      for (const purpose of channel.purposes) states[purpose] = await this.stateOf(username, { id: r.id }, purpose);
      rows.push({ id: r.id, channel: channel.id, label: channel.label, address: r.subject, createdAt: r.createdAt, states });
    }
    const now = Date.now();
    const waiting = [...this.pending.values()]
      .filter((p) => p.username === username && now <= p.expiresAt)
      .map((p) => ({ channel: p.channel, label: this.get(p.channel)?.label ?? p.channel, address: p.address }));
    const addable = this.list().filter((c) => c.addressKind && c.state().offered).map((c) => ({ id: c.id, label: c.label }));
    const own = await this.addressStore()?.accountEmailLink?.(username);
    const account = own && !rows.some((r) => r.channel === 'email' && r.address === own)
      ? { address: own, states: { 'signin-link': await this.stateOf(username, { account: true }, 'signin-link'), notice: 'off' as AddressState } }
      : null;
    const wording = async (scope: ConsentScope): Promise<ChannelSection['signInConsent']> => {
      const [doc] = (await this.engine.getManager<ConsentReader>('ConsentManager')?.documents?.(scope)) ?? [];
      return doc ? { id: doc.id, version: doc.version, title: doc.title ?? doc.id } : null;
    };
    return {
      inApp: true, addable, rows, waiting, account,
      signInConsent: await wording(CHANNEL_SIGNIN_LINK_CONSENT_SCOPE),
      noticeConsent: await wording(CHANNEL_NOTICE_CONSENT_SCOPE),
      signInChannel: await this.getSignInChannel(username),
      delivery: await this.deliveryFor(ctx, ctx.username)
    };
  }

  /**
   * The person turns one purpose on or off for one of their own address rows
   * (R4, R7). On records their consent to the wording `seen`. Off withdraws
   * it; for sign-in links it is refused when the row is the last way in
   * (R14), a carried-over consent is confirmed and then withdrawn so the
   * history shows both (D4), and a preference naming the row is cleared.
   * ConsentManager's own checks (the person, `profile-manage`, audit first)
   * apply to both.
   */
  async setConsent(ctx: ActorContext, rowId: string, purpose: Purpose, on: boolean, seen: ConsentSeen[]): Promise<{ ok: true } | { ok: false; reason: string }> {
    const username = ctx.username;
    const refuse = async (why: string, reason = 'This cannot be changed now. Reload the page and try again.'): Promise<{ ok: false; reason: string }> => {
      logger.info(`[ChannelManager] ${username} could not turn ${String(purpose)} ${on ? 'on' : 'off'}: ${why}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why, purpose, address: rowId });
      return { ok: false, reason };
    };
    if (delegated(ctx)) return refuse('delegated');
    const row = this.addressStore()?.channelAddress(rowId) ?? null;
    const channel = row ? this.list().find((c) => c.credentialKind === row.kind) : undefined;
    if (!row || row.username !== username || !channel) return refuse('no-address');
    if (!channel.purposes.includes(purpose)) return refuse('purpose');
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    if (!consent?.accept || !consent.withdrawOwn) return refuse('no-consent-records');
    const scope = SCOPE_OF[purpose];
    try {
      if (on) {
        await consent.accept(ctx, scope, seen, 'profile', rowId);
      } else {
        const state = await this.stateOf(username, { id: rowId }, purpose);
        if (purpose === 'signin-link' && (state === 'on' || state === 'on-carried-over')
          && !(await this.addressStore()?.keepsWayInWithout?.(username, rowId))) {
          return refuse('last-way-in', LAST_WAY_IN);
        }
        if (state === 'on-carried-over') {
          const current = ((await consent.documents?.(scope)) ?? []).map((d) => ({ id: d.id, version: d.version }));
          await consent.accept(ctx, scope, current, 'carried-over-confirm', rowId);
        }
        await consent.withdrawOwn(ctx, scope, rowId, 'profile');
        if (purpose === 'signin-link' && (await this.savedSignInChannel(username)) === rowId) await this.setSignInChannel(ctx, null);
      }
    } catch (err) {
      return refuse('consent-refused', err instanceof Error ? err.message : 'This cannot be changed now.');
    }
    logger.info(`[ChannelManager] ${username} turned ${purpose} ${on ? 'on' : 'off'} on ${channel.id}`);
    return { ok: true };
  }

  // ── Sending ────────────────────────────────────────────────────────────

  /** Send one message to one of `username`'s verified address rows, by its id. */
  async send(username: string, addressId: string, message: OutboundMessage): Promise<SendResult> {
    const row = this.addressStore()?.channelAddress(addressId) ?? null;
    const channel = row ? this.list().find((c) => c.credentialKind === row.kind) : undefined;
    const sys = markSubject({ username, isAuthenticated: false, roles: [] }) as unknown as ActorContext;
    if (!row || row.username !== username || !channel || (row.kind !== 'email' && row.kind !== 'sms')) {
      logger.warn(`[ChannelManager] refused a ${message.kind} for ${username}: no such address`);
      await this.audit(sys, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { kind: message.kind, why: 'no-address' });
      return { ok: false, reason: 'no-address' };
    }
    const ref: AddressRef = { id: row.id, kind: row.kind, subject: row.subject };
    const result = await channel.send(ref, message);
    const meta = { channel: channel.id, kind: message.kind, address: row.id, outcome: result.ok ? 'sent' : 'failed' };
    if (result.ok) {
      logger.info(`[ChannelManager] ${message.kind} sent to ${username} on ${channel.id}`);
      await this.audit(sys, AUDIT_EVENT.CHANNEL_SEND, 'success', meta);
    } else {
      logger.warn(`[ChannelManager] ${message.kind} to ${username} on ${channel.id} failed: ${result.reason ?? 'unknown'}`);
      await this.audit(sys, AUDIT_EVENT.CHANNEL_SENDFAIL, 'failure', meta);
    }
    return result;
  }

  // ── The preference file ────────────────────────────────────────────────

  /** The address row id the person prefers for sign-in links, or null. */
  async getSignInChannel(username: string): Promise<string | null> {
    const saved = await this.savedSignInChannel(username);
    // The row may have been removed or turned off since it was chosen.
    return saved && (await this.signInUsable(username, saved)) ? saved : null;
  }

  /** The row id in the person's preference file, whether or not it is still usable. */
  private async savedSignInChannel(username: string): Promise<string | null> {
    const file = this.preferencePath(username);
    if (!file) return null;
    let saved: PreferenceFile;
    try {
      saved = JSON.parse(await fs.promises.readFile(file, 'utf8')) as PreferenceFile;
    } catch {
      return null;
    }
    // A file from an earlier account of the same name is not this account's.
    if (saved.account !== (await this.accountCreated(username))) return null;
    return typeof saved.signInChannel === 'string' ? saved.signInChannel : null;
  }

  /** The file's fields when it is this account's, else none: a file from an earlier account of the same name is dropped. */
  private async readPreferenceFile(file: string, account: string | null): Promise<Partial<PreferenceFile>> {
    try {
      const saved = JSON.parse(await fs.promises.readFile(file, 'utf8')) as PreferenceFile;
      return saved && typeof saved === 'object' && saved.account === account ? saved : {};
    } catch {
      return {};
    }
  }

  /** The row exists, is the person's, and is on for sign-in links. */
  private async signInUsable(username: string, rowId: string): Promise<boolean> {
    const found = this.addressStore()?.channelAddress(rowId) ?? null;
    if (!found || found.username !== username) return false;
    const state = await this.stateOf(username, { id: rowId }, 'signin-link');
    return state === 'on' || state === 'on-carried-over';
  }

  /** Set (or clear, with null) the person's own preferred sign-in address. */
  async setSignInChannel(ctx: ActorContext, addressId: string | null, username: string = ctx.username): Promise<void> {
    if (ctx.username !== username || delegated(ctx) || (ctx as { isAuthenticated?: boolean }).isAuthenticated === false) {
      logger.warn(`[ChannelManager] ${ctx.username} was refused setting the sign-in channel of ${username}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why: 'not-own-preference' });
      throw new ChannelRefused('Only the person chooses their own sign-in channel');
    }
    const own = addressId === null ? null : this.addressStore()?.channelAddress(addressId) ?? null;
    if (addressId !== null && own?.username !== username) {
      logger.warn(`[ChannelManager] ${username} was refused a sign-in channel that is not one of their addresses`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why: 'not-own-address' });
      throw new ChannelRefused('That is not one of your addresses');
    }
    if (addressId !== null && !(await this.signInUsable(username, addressId))) {
      logger.warn(`[ChannelManager] ${username} was refused a sign-in channel that is not on for sign-in links`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why: 'not-on-for-signin' });
      throw new ChannelRefused('Turn sign-in links on for that address first');
    }
    const file = this.preferencePath(username);
    if (!file) throw new ChannelRefused('This preference cannot be saved on this site.');
    const account = await this.accountCreated(username);
    // Keep the file's other fields (#1969): a save of one preference never wipes another.
    const body: PreferenceFile = { ...(await this.readPreferenceFile(file, account)), account, signInChannel: addressId, updatedAt: new Date().toISOString() };
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_PREFERENCE, 'success', { address: addressId });
    await this.writeOwnerOnly(file, body);
    logger.info(`[ChannelManager] ${username} set their sign-in channel`);
  }

  // ── How the person wants a document delivered (#1969) ─────────────────

  /** The person's saved delivery choice, `[]` when they have not chosen. Read under IdentityManager's door for `ctx`. */
  async getDelivery(ctx: ActorContext, identifier: string): Promise<DeliveryMethod[]> {
    const person = await this.identities()?.getByIdentifier(ctx, identifier);
    return deliveryOf(person);
  }

  /**
   * Save how `identifier` (an account's username, or `person:<uuid>` for a
   * person with no account) wants a document delivered: `email`, `mail`, both,
   * or `[]` to clear. The choice is one `delivery` list on their identity
   * record, so an add-on reads it from core and nothing is kept twice.
   *
   * The person sets their own; another person's is set by someone IdentityManager's
   * door lets (`identity-manage`, an admin). A token, share link or proxy never
   * sets one. A method is saved only while its address is on file: `email`
   * needs an email address, `mail` a postal address (home or mailing), else
   * the save is refused saying what to add, and nothing is written.
   */
  async setDelivery(ctx: ActorContext, identifier: string, methods: readonly DeliveryMethod[]): Promise<void> {
    const refuse = async (why: string, message: string): Promise<never> => {
      logger.warn(`[ChannelManager] ${ctx.username} was refused a delivery choice for ${identifier}: ${why}`);
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why, purpose: 'delivery' });
      throw new ChannelRefused(message);
    };
    if (delegated(ctx) || (ctx as { isAuthenticated?: boolean }).isAuthenticated === false) {
      return refuse('delegated', 'Only the person, or an administrator, chooses how a document is delivered');
    }
    const given: readonly unknown[] = Array.isArray(methods) ? (methods as readonly unknown[]) : [null];
    if (given.some((m) => !DELIVERY_METHODS.includes(m as DeliveryMethod))) {
      return refuse('unknown-method', 'A document is delivered by email or by postal mail');
    }
    const chosen = DELIVERY_METHODS.filter((m) => methods.includes(m));
    const identities = this.identities();
    if (!identities) return refuse('no-identities', 'This choice cannot be saved on this site.');
    let person: Person | null;
    try {
      person = await identities.getByIdentifier(ctx, identifier);
    } catch {
      return refuse('not-permitted', 'You cannot change how this person is reached');
    }
    if (!person) return refuse('no-person', 'There is no such person');
    const found = await this.addressesOf(person);
    if (chosen.includes('email') && !found.email) return refuse('no-email', 'Add an email address first, to have documents sent by email');
    if (chosen.includes('mail') && !found.postalAddress) return refuse('no-postal-address', 'Add a postal address first, to have documents sent by postal mail');
    let saved: Person | null;
    try {
      saved = await identities.update(ctx, person['@id'], { delivery: chosen });
    } catch {
      return refuse('not-permitted', 'You cannot change how this person is reached');
    }
    // The record was deleted between the read and the write: nothing was saved, so say so.
    if (!saved) return refuse('no-person', 'There is no such person');
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_PREFERENCE, 'success', { delivery: chosen, subject: identifier });
    logger.info(`[ChannelManager] ${ctx.username} set the delivery choice of ${identifier}`);
  }

  /**
   * Where a document for `identifier` goes now. The choice, when the address
   * for it is on file. Nothing chosen: email if there is an address, else
   * postal mail. A chosen method whose address is gone is listed in `missing`
   * and the other method is used when it can be; with neither, `methods` is
   * empty and the caller must tell a person (never skip them silently).
   */
  async resolveDelivery(ctx: ActorContext, identifier: string): Promise<DeliveryResolution> {
    const person = await this.identities()?.getByIdentifier(ctx, identifier);
    if (!person) return { methods: [], source: 'none', email: null, postalAddress: null, missing: [] };
    const { email, postalAddress } = await this.addressesOf(person);
    const have = (m: DeliveryMethod): boolean => (m === 'email' ? email !== null : postalAddress !== null);
    const chosen = deliveryOf(person);
    const base = { email, postalAddress };
    if (chosen.length === 0) {
      const methods = DELIVERY_METHODS.filter(have).slice(0, 1);
      return { ...base, methods, source: methods.length ? 'default' : 'none', missing: [] };
    }
    const missing = chosen.filter((m) => !have(m));
    const usable = chosen.filter(have);
    if (usable.length > 0) return { ...base, methods: usable, source: 'chosen', missing };
    const other = DELIVERY_METHODS.filter(have).slice(0, 1);
    return { ...base, methods: other, source: other.length ? 'fallback' : 'none', missing };
  }

  /** The role told to post a letter, or about a person who cannot be reached: `ngdpbase.communication.postal-mail.role`, `admin` when unset or blank (#1969). */
  private postalMailRole(): string {
    return String(this.setting('ngdpbase.communication.postal-mail.role', 'admin') ?? '').trim() || 'admin';
  }

  /**
   * Ask the people who handle postal mail to post `doc` to `identifier`
   * (#1969). The site posts no letters: one notice goes to the holders of
   * {@link postalMailRole} with who to send it to, at which postal address,
   * and a link to the document. It names no email address. A request does not
   * give its reader access to the document; they need permission for it.
   *
   * With no postal address on file nothing can be posted, so the same role is
   * told the person cannot be reached ({@link reportDeliveryGap}'s notice) and
   * `no-address` is returned. `nobody` when there was no one to tell.
   */
  async requestPostalMail(ctx: ActorContext, identifier: string, doc: DeliveryDocument): Promise<'requested' | 'no-address' | 'nobody'> {
    const person = await this.identities()?.getByIdentifier(ctx, identifier);
    const postal = person ? postalAddressOf(person) : null;
    if (!person || !postal) {
      if (person) await this.tellPostalRole('warning', `Cannot reach ${personName(person)}: no postal address`, `${personName(person)} has no postal address on file, so "${doc.title}" cannot be posted. Add one on their record. Document: ${doc.link}`);
      return 'no-address';
    }
    const sent = await this.tellPostalRole('info', `Post a letter to ${personName(person)}: ${doc.title}`, `Please post "${doc.title}" to ${personName(person)}, ${addressLine(postal)}. Document: ${doc.link}`);
    return sent ? 'requested' : 'nobody';
  }

  /**
   * {@link resolveDelivery}, and a notice to the holders of the configured
   * role (#1969) whenever a person cannot be reached as they chose: no email
   * and no postal address at all, or a method they saved whose address has
   * gone missing since, even when the other method still works. Nobody is
   * skipped silently. The notice names the person, what is missing and the
   * document; it carries no address. Returns what {@link resolveDelivery} says.
   */
  async reportDeliveryGap(ctx: ActorContext, identifier: string, doc: DeliveryDocument): Promise<DeliveryResolution> {
    const resolved = await this.resolveDelivery(ctx, identifier);
    const person = await this.identities()?.getByIdentifier(ctx, identifier);
    if (!person || (resolved.methods.length > 0 && resolved.missing.length === 0)) return resolved;
    const lost = resolved.missing.map((m) => (m === 'email' ? 'email address' : 'postal address'));
    if (resolved.methods.length === 0) {
      const what = lost.length ? `The ${lost.join(' and ')} they chose is gone, and they have no other address` : 'They have no email or postal address';
      await this.tellPostalRole('warning', `Cannot reach ${personName(person)}: ${doc.title}`, `${what}, so "${doc.title}" cannot be delivered to ${personName(person)}. Add an address on their record. Document: ${doc.link}`);
    } else {
      await this.tellPostalRole('warning', `Address missing for ${personName(person)}: ${doc.title}`, `${personName(person)} chose delivery by ${lost.join(' and ')}, which is no longer on file. "${doc.title}" goes by ${resolved.methods.map((m) => (m === 'email' ? 'email' : 'postal mail')).join(' and ')} instead. Add the address back on their record. Document: ${doc.link}`);
    }
    return resolved;
  }

  /** One notice to the holders of the configured role; true when someone was told. */
  private async tellPostalRole(level: 'info' | 'warning', title: string, message: string): Promise<boolean> {
    const notifier = this.engine.getManager<RoleNotifier>('NotificationManager');
    const id = await notifier?.notifyRoleHolders(this.postalMailRole(), { level, title, message });
    if (!id) logger.error(`[ChannelManager] nobody could be told: ${title}`);
    return Boolean(id);
  }

  /** The email and the postal address on file for a person; each null when there is none. */
  private async addressesOf(person: Person): Promise<{ email: string | null; postalAddress: PostalAddress | null }> {
    let email = recordEmailOf(person);
    const username = person.identifier;
    if (!email && !username.startsWith('person:')) {
      // The account's own email, from UserManager: AuthManager.accountEmailLink answers null unless magic-link sign-in is on.
      const user = await this.engine.getManager<{ getUser(u: string): Promise<{ email?: unknown } | null | undefined> }>('UserManager')?.getUser(username).catch(() => null);
      email = typeof user?.email === 'string' && user.email.trim() ? user.email.trim() : null;
      if (!email) {
        // The caller was authorized to read this person by IdentityManager's door; reading their verified email rows is part of that read.
        const rows = await this.addressStore()?.listCredentials(systemContext(this.engine, `find ${username}'s verified email to deliver a document to them (#1969)`), username).catch(() => []) ?? [];
        email = rows.find((r) => r.kind === 'email')?.subject ?? null;
      }
    }
    return { email, postalAddress: postalAddressOf(person) };
  }

  private identities(): IdentityStore | null {
    return this.engine.getManager<IdentityStore>('IdentityManager') ?? null;
  }

  /**
   * The account `username` was deleted (`AuthManager.closeAccess`): its
   * preference file, pending verifications and per-person send counts go. The
   * per-destination counts stay, as they are about the address, not the account.
   */
  async removeAccount(username: string): Promise<void> {
    for (const [t, p] of this.pending) if (p.username === username) this.pending.delete(t);
    for (const key of this.sends.keys()) if (key.startsWith(`${username}|`)) this.sends.delete(key);
    const file = this.preferencePath(username);
    if (file) await fs.promises.rm(file, { force: true });
    logger.info(`[ChannelManager] removed the channel data of deleted account ${username}`);
  }

  private preferencePath(username: string): string | null {
    if (!this.storageDir || !username || !/^[A-Za-z0-9._@-]+$/.test(username) || username.startsWith('.')) return null;
    // `cutover.json` and `enrol-backfill.json` are the instance's markers; on a case-insensitive disk any spelling of it is.
    if (username.toLowerCase() === CUTOVER || username.toLowerCase() === ENROL_BACKFILL) return null;
    return path.join(this.storageDir, `${username}.json`);
  }

  private async accountCreated(username: string): Promise<string | null> {
    const user = await this.engine.getManager<{ getUser(u: string): Promise<{ createdAt?: string } | null | undefined> }>('UserManager')?.getUser(username);
    return user?.createdAt ?? null;
  }

  // ── Throttle ───────────────────────────────────────────────────────────

  private recent(key: string, windowMs: number): number {
    const now = Date.now();
    return (this.sends.get(key) ?? []).filter((t) => now - t < windowMs).length;
  }

  private destinationKey(address: string): string {
    return `dest:${createHash('sha256').update(address).digest('hex')}`;
  }

  private throttled(username: string, channel: string, address: string): boolean {
    const key = `${username}|${channel}`;
    return this.recent(key, MINUTE_MS) >= Number(this.setting('ngdpbase.channels.throttle.verify-per-minute', 1))
      || this.recent(key, HOUR_MS) >= Number(this.setting('ngdpbase.channels.throttle.verify-per-hour', 5))
      || this.recent(this.destinationKey(address), DAY_MS) >= Number(this.setting('ngdpbase.channels.throttle.verify-per-destination-per-day', 3));
  }

  private count(username: string, channel: string, address: string): void {
    const now = Date.now();
    for (const key of [`${username}|${channel}`, this.destinationKey(address)]) {
      this.sends.set(key, [...(this.sends.get(key) ?? []).filter((t) => now - t < DAY_MS), now]);
    }
  }

  private sweep(): void {
    const now = Date.now();
    for (const [t, p] of this.pending) if (now > p.expiresAt) this.pending.delete(t);
  }

  private addressStore(): AddressStore | null {
    return this.engine.getManager<AddressStore>('AuthManager') ?? null;
  }

  private async audit(ctx: ActorContext, eventType: AuditEvent['eventType'], result: 'success' | 'failure', metadata: Record<string, unknown>): Promise<void> {
    const who = actorOf(ctx);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType,
      ...who,
      action: eventType,
      result,
      severity: result === 'failure' ? 'medium' : 'low',
      resource: ctx.username,
      resourceType: 'account',
      metadata: { ...who.metadata, ...metadata }
    }, (err) => logger.warn(`[ChannelManager] audit ${eventType} not recorded: ${err instanceof Error ? err.message : String(err)}`));
  }
}

export default ChannelManager;
