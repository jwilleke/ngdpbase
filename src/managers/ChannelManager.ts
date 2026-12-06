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
import { actorOf, type ActorContext } from '../context/ActorContext.js';
import { recordAuditEvent, type AuditEventSink, type AuditEvent } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import { emailDomain } from '../utils/emailForLog.js';
import { CHANNEL_NOTICE_CONSENT_SCOPE, CHANNEL_SIGNIN_LINK_CONSENT_SCOPE, type ConsentScope } from '../types/Consent.js';
import EmailChannel from '../channels/EmailChannel.js';
import InAppChannel from '../channels/InAppChannel.js';
import type { AddressRef, ChannelProvider, OutboundMessage, Purpose, SendResult } from '../channels/types.js';

const STORAGE_KEY = 'ngdpbase.channels.storagedir';
const VERIFY_TTL_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The only answer to an address that cannot be added: it never says who holds it. */
export const ADDRESS_REFUSED = 'This address cannot be used. Use another.';

export type VerificationOutcome = 'sent' | 'invalid' | 'unavailable' | 'throttled' | 'failed' | 'refused';
export type AddressState = 'off' | 'waiting' | 'on';

/** What the "How we reach you" section on /profile shows; never a token. */
export interface ChannelSection {
  /** In-app notices: always on, no switch (R9). */
  inApp: true;
  /** The offered channels an address can be added to. */
  addable: Array<{ id: string; label: string }>;
  rows: Array<{ id: string; channel: string; label: string; address: string; createdAt: string; states: Record<Purpose, AddressState> }>;
  /** Addresses typed whose link is not confirmed yet. */
  waiting: Array<{ channel: string; label: string; address: string }>;
}

/** A verified address row as AuthManager returns it. */
interface AddressRow { id: string; username: string; kind: string; subject: string }

interface AddressStore {
  /** Write a verified address row; null when the address cannot be added (another account holds it). */
  addChannelAddress(ctx: ActorContext, username: string, kind: 'email' | 'sms', subject: string): Promise<string | null>;
  channelAddress(id: string): AddressRow | null;
  listCredentials(ctx: ActorContext, username: string): Promise<Array<{ id: string; kind: string; subject: string; createdAt: string }>>;
}

interface ConsentReader {
  keepsRecords?(): boolean;
  documents?(scope: ConsentScope): Promise<unknown[]>;
  pendingFor?(username: string, scope: ConsentScope, subject?: string): Promise<unknown[]>;
}

interface PendingVerification { username: string; channel: string; address: string; expiresAt: number }

interface PreferenceFile { account: string | null; signInChannel: string | null; updatedAt: string }

const SCOPE_OF: Record<Purpose, ConsentScope> = {
  'signin-link': CHANNEL_SIGNIN_LINK_CONSENT_SCOPE,
  notice: CHANNEL_NOTICE_CONSENT_SCOPE
};

/** A token, a share link or someone acting for the person: never the person themselves. */
function delegated(ctx: ActorContext): boolean {
  return Boolean(ctx.viaToken || ctx.viaShare || ctx.viaProxy);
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
    logger.info(`📨 ChannelManager initialized (${this.list().map((c) => c.id).join(', ')})`);
  }

  private configuredStorageDir(): string | null {
    return this.engine.getManager<ConfigurationManager>('ConfigurationManager')
      ?.getResolvedDataPath(STORAGE_KEY, './data/channels') ?? null;
  }

  /** The preference files are in the backup; a backup from before #2629 has none, so it is optional. */
  override backupFolders(): BackupFolder[] {
    return [{ part: 'channels', folder: this.storageDir ?? this.configuredStorageDir(), optional: true }];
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
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: channelId, why: 'delegated' });
      return 'refused';
    }
    const channel = this.get(channelId);
    const address = typeof rawAddress === 'string' ? rawAddress.trim().toLowerCase() : '';
    if (!channel || channel.addressKind !== 'email' || !channel.credentialKind || !EMAIL_PATTERN.test(address)) {
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { channel: channelId, why: 'invalid' });
      return 'invalid';
    }
    if (!channel.state().offered) {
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
    const result = await channel.send({ id: '', kind: channel.credentialKind, subject: address }, {
      kind: 'verification',
      subject: 'Confirm this address',
      text: ['Open this link to confirm this address for messages from this site:', '', url, '', 'It works once, for 30 minutes. If you did not ask for this, ignore it.'].join('\n'),
      html: `<p><a href="${url}">Confirm this address for messages from this site</a></p><p>It works once, for 30 minutes. If you did not ask for this, ignore it.</p>`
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
   * with a standing consent at the current wording, else `off`.
   */
  async stateOf(username: string, row: { id?: string; channel?: string; address?: string }, purpose: Purpose): Promise<AddressState> {
    if (!row.id) {
      const address = row.address?.trim().toLowerCase();
      const now = Date.now();
      return [...this.pending.values()].some((p) => p.username === username && p.channel === row.channel && p.address === address && now <= p.expiresAt)
        ? 'waiting'
        : 'off';
    }
    const consent = this.engine.getManager<ConsentReader>('ConsentManager');
    // pendingFor answers nothing both when all is accepted and when there is
    // no consent folder or no wording, so `on` needs the other two as well.
    if (!consent?.keepsRecords?.()) return 'off';
    const scope = SCOPE_OF[purpose];
    const docs = await consent.documents?.(scope);
    if (!Array.isArray(docs) || docs.length === 0) return 'off';
    const pendingDocs = await consent.pendingFor?.(username, scope, row.id);
    return Array.isArray(pendingDocs) && pendingDocs.length === 0 ? 'on' : 'off';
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
    return { inApp: true, addable, rows, waiting };
  }

  // ── Sending ────────────────────────────────────────────────────────────

  /** Send one message to one of `username`'s verified address rows, by its id. */
  async send(username: string, addressId: string, message: OutboundMessage): Promise<SendResult> {
    const row = this.addressStore()?.channelAddress(addressId) ?? null;
    const channel = row ? this.list().find((c) => c.credentialKind === row.kind) : undefined;
    const sys = { username, isAuthenticated: false, roles: [] } as unknown as ActorContext;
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

  /** Set (or clear, with null) the person's own preferred sign-in address. */
  async setSignInChannel(ctx: ActorContext, addressId: string | null, username: string = ctx.username): Promise<void> {
    if (ctx.username !== username || delegated(ctx) || (ctx as { isAuthenticated?: boolean }).isAuthenticated === false) {
      await this.audit(ctx, AUDIT_EVENT.CHANNEL_REFUSE, 'failure', { why: 'not-own-preference' });
      throw new Error('Only the person chooses their own sign-in channel');
    }
    const file = this.preferencePath(username);
    if (!file) throw new Error('No channels folder is configured');
    const body: PreferenceFile = { account: await this.accountCreated(username), signInChannel: addressId, updatedAt: new Date().toISOString() };
    await this.audit(ctx, AUDIT_EVENT.CHANNEL_PREFERENCE, 'success', { address: addressId });
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.promises.chmod(path.dirname(file), 0o700);
    const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
    await fs.promises.rename(tmp, file);
    logger.info(`[ChannelManager] ${username} set their sign-in channel`);
  }

  private preferencePath(username: string): string | null {
    if (!this.storageDir || !username || !/^[A-Za-z0-9._@-]+$/.test(username) || username.startsWith('.')) return null;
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
