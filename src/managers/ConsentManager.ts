/**
 * ConsentManager — what each person has accepted, and asking them (#1603).
 *
 * It owns two things and asks for everything else:
 *
 * - __The records.__ One append-only file per account
 *   (`ngdpbase.consent.storagedir`, `FileConsentProvider`), owner-only: which
 *   document, which version, its effective date, when, and who and how.
 * - __The prompts.__ Which documents a person still has to accept: core's
 *   (`ngdpbase.consent.documents`, asked at sign-up and at an interactive
 *   sign-in) and each add-on's (asked before its per-person switch turns on,
 *   and again on a version change when the person next uses it).
 * - __The recovery words (#1928).__ A user's confirmation that they saved
 *   their recovery words (`RECOVERY_WORDS_CONSENT_SCOPE`), bound to the set
 *   of words it is about (`subject`): asked where the words are shown, and
 *   reminded by a banner — it never holds a session. An admin's confirmation
 *   that they saved the organization's shared-folders recovery words
 *   (`SHARED_FOLDERS_WORDS_CONSENT_SCOPE`, #2124) is the same kind of consent,
 *   bound to the organization's set of words.
 *
 * The documents themselves are pages, read when asked (`version:` and
 * `effective:` front matter), never copied. Whether a person has accepted
 * the current version is derived each time from their records and the page,
 * so a version change "clears" everyone's acceptance without touching a
 * record. Per-use consents — apps approved through `/oidc`, share links —
 * stay with their owners (OidcManager, ShareManager).
 *
 * Only the person accepts, for themselves: never a token, a share or a proxy
 * acting for them, and never an administrator on their behalf. Each
 * acceptance is recorded in the audit log (`consent-grant`, on-failure
 * refuse) before it is stored.
 */
import BaseManager, { type BackupFolder } from './BaseManager.js';
import logger from '../utils/logger.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import FileConsentProvider from '../providers/FileConsentProvider.js';
import { actorOf, isJobContext, type ActorContext } from '../context/ActorContext.js';
import { systemContext } from '../context/bootActions.js';
import { recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { AUDIT_EVENT } from '../utils/auditEventNames.js';
import {
  CHANNEL_CONSENT_SCOPES,
  CHANNEL_SIGNIN_LINK_CONSENT_SCOPE,
  CORE_CONSENT_SCOPE,
  RESERVED_CONSENT_SCOPES,
  SUBJECT_CONSENT_DOCUMENTS,
  SUBJECT_CONSENT_SCOPES,
  type AddonConsentRegistration,
  type ConsentDocument,
  type ConsentRecord,
  type ConsentScope,
  type ConsentSeen,
  type ConsentStatus
} from '../types/Consent.js';

export const CONSENT_DOCUMENTS_KEY = 'ngdpbase.consent.documents';
const CONSENT_STORAGE_KEY = 'ngdpbase.consent.storagedir';
const DEFAULT_DOCUMENTS = ['terms-of-service', 'privacy-policy'];
/** Where a missing consent page is restored (#2354). */
const SYNC_FIX = { fixUrl: '/admin/required-pages', fixLabel: 'Open Admin → Required Pages Sync' };

/** Refused: not this person, not signed in themselves, or not allowed. Nothing was recorded. */
export class ConsentRefusedError extends Error {
  override readonly name = 'ConsentRefusedError';
  /** Set when the refusal is that the account is inactive or gone (#2721), so a caller can tell it from a real error. */
  constructor(message: string, readonly reason?: 'no-active-account') {
    super(message);
  }
}

/** A document changed (or appeared) after the person was shown it; show it again. Nothing was recorded. */
export class ConsentChangedError extends Error {
  override readonly name = 'ConsentChangedError';
}

/** The documents of one scope with this person's state, for "Your consents". */
export interface ConsentScopeStatus {
  scope: ConsentScope;
  statuses: ConsentStatus[];
}

interface PageMetadataReader {
  getPageMetadata(identifier: string, ctx: ActorContext): Promise<Record<string, unknown> | null>;
}

interface AccountReader {
  getUser(username: string): Promise<{ username?: string; createdAt?: string; isActive?: boolean } | null | undefined>;
}

/** `version:` as a string; empty when the page names none. */
function versionOf(value: unknown): string {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return typeof value === 'string' ? value.trim() : '';
}

/** `effective:` as `YYYY-MM-DD` (YAML reads a bare date as a Date), or null. */
function effectiveOf(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  if (typeof value === 'string' && value.trim()) return value.trim();
  return null;
}

/** A path prefix an add-on serves, normalised: leading slash, no trailing one. */
function normalisePrefix(prefix: string): string {
  const p = `/${prefix.trim().replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return p === '/' ? '' : p;
}

class ConsentManager extends BaseManager {
  readonly description = 'What each person has accepted — core\'s terms and add-ons\' documents — and asking them (#1603)';

  private provider: FileConsentProvider | null = null;
  private storageDir: string | null = null;
  /** Add-on slug → its documents and the paths it is used at, registered at load. */
  private readonly addons = new Map<string, { documents: string[]; paths: string[] }>();
  /** Username → their records, read once and dropped on every write. */
  private readonly cache = new Map<string, ConsentRecord[]>();
  /** Document id → why it cannot be asked for (the needs-attention reason is made from these), and whether it comes with an add-on (core's Required Pages Sync does not restore those). */
  /** `setting`: the consent documents setting is part of the fix. `fix`: where in the app it is done (none for an add-on's page). */
  private readonly problems = new Map<string, { text: string; setting: boolean; fix?: { fixUrl: string; fixLabel: string } }>();
  private attentionReason: string | null = null;

  constructor(engine: WikiEngine) {
    super(engine);
  }

  async initialize(config: Record<string, unknown> = {}): Promise<void> {
    await super.initialize(config);
    const dir = this.configuredStorageDir();
    this.storageDir = dir;
    if (!dir || !this.preflightConfiguredPath(CONSENT_STORAGE_KEY, dir).ok) {
      logger.warn('[ConsentManager] no usable consent folder: nobody is asked to accept anything until it is fixed');
      return;
    }
    this.provider = new FileConsentProvider(dir);
    this.provider.initialize();
    logger.info(`📜 ConsentManager initialized (${dir})`);
  }

  private configuredStorageDir(): string | null {
    return this.engine.getManager<ConfigurationManager>('ConfigurationManager')
      ?.getResolvedDataPath(CONSENT_STORAGE_KEY, './data/consent') ?? null;
  }

  /** The consent records folder is in the backup (#1985); a backup from before #1603 has none, so it is optional. */
  override backupFolders(): BackupFolder[] {
    return [{ part: 'consent', folder: this.storageDir ?? this.configuredStorageDir(), optional: true }];
  }

  // ── Documents ──────────────────────────────────────────────────────────

  /**
   * An add-on's documents (#1603), registered from its `register()`. Each id
   * must start `<slug>-`, so an add-on can never register core's documents or
   * another add-on's; the add-on must be per-person (`perPerson: true`),
   * since its documents are accepted when a person turns it on. Registering
   * twice replaces the first.
   */
  registerAddonDocuments(slug: string, registration: AddonConsentRegistration): void {
    if (RESERVED_CONSENT_SCOPES.includes(slug)) throw new Error(`'${slug}' is a consent scope core keeps for itself`);
    const addons = this.engine.getManager<{ isPerPerson?(s: string): boolean }>('AddonsManager');
    if (!addons?.isPerPerson?.(slug)) {
      throw new Error(`Add-on '${slug}' is not per-person, so it has no switch for its documents to guard (set "perPerson": true in the "ngdpbase" block of its package.json)`);
    }
    const documents = Array.isArray(registration?.documents) ? registration.documents : [];
    if (documents.length === 0) throw new Error(`Add-on '${slug}' registered no documents`);
    for (const id of documents) {
      if (typeof id !== 'string' || !id.startsWith(`${slug}-`) || id.length <= slug.length + 1) {
        throw new Error(`Add-on '${slug}' may register only documents named '${slug}-…', not '${String(id)}'`);
      }
    }
    const paths = (Array.isArray(registration.paths) ? registration.paths : [])
      .filter((p): p is string => typeof p === 'string')
      .map(normalisePrefix)
      .filter((p) => p !== '');
    this.addons.set(slug, { documents: [...documents], paths });
    logger.info(`📜 [ConsentManager] ${slug} registered ${documents.join(', ')}${paths.length ? ` (asked at ${paths.join(', ')})` : ''}`);
  }

  /** The add-ons that registered documents, in registration order. */
  registeredAddons(): string[] {
    return [...this.addons.keys()];
  }

  /** The add-on whose registered path `path` is under, or null. */
  addonForPath(path: string): string | null {
    for (const [slug, { paths }] of this.addons) {
      if (paths.some((p) => path === p || path.startsWith(`${p}/`))) return slug;
    }
    return null;
  }

  /** Every document id a person may be asked to accept, core's and every add-on's: the pages that stay readable while they are asked. */
  allDocumentIds(): string[] {
    return [
      ...this.documentIds(CORE_CONSENT_SCOPE),
      ...SUBJECT_CONSENT_SCOPES.flatMap((s) => this.documentIds(s)),
      ...[...this.addons.values()].flatMap((a) => a.documents)
    ];
  }

  private documentIds(scope: ConsentScope): string[] {
    // #1928, #2124: core's subject-bound scopes each have one document.
    if (SUBJECT_CONSENT_SCOPES.includes(scope)) return [SUBJECT_CONSENT_DOCUMENTS[scope]];
    if (scope === CORE_CONSENT_SCOPE) {
      const configured = this.engine.getManager<ConfigurationManager>('ConfigurationManager')?.getProperty(CONSENT_DOCUMENTS_KEY, DEFAULT_DOCUMENTS);
      return Array.isArray(configured) ? configured.filter((d): d is string => typeof d === 'string' && d.trim() !== '') : [];
    }
    return this.addons.get(scope)?.documents ?? [];
  }

  /**
   * The documents of `scope` as they stand now. A page that is missing, or
   * has no `version:`, is left out — nobody is asked for it, nothing is
   * blocked — and ConsentManager needs attention until it is back.
   */
  async documents(scope: ConsentScope = CORE_CONSENT_SCOPE): Promise<ConsentDocument[]> {
    const docs: ConsentDocument[] = [];
    for (const id of this.documentIds(scope)) {
      const doc = await this.readDocument(id, scope);
      if (doc) docs.push(doc);
    }
    this.reportProblems();
    return docs;
  }

  private async readDocument(id: string, scope: ConsentScope): Promise<ConsentDocument | null> {
    const pages = this.engine.getManager<PageMetadataReader>('PageManager');
    let meta: Record<string, unknown> | null = null;
    try {
      meta = pages ? await pages.getPageMetadata(id, systemContext(this.engine, 'read a document people are asked to accept (#1603)')) : null;
    } catch (err) {
      logger.warn(`[ConsentManager] could not read the page '${id}': ${(err as Error).message}`);
    }
    const whose = scope === CORE_CONSENT_SCOPE ? '' : ` (${scope})`;
    const core = scope === CORE_CONSENT_SCOPE;
    const addon = !core && !SUBJECT_CONSENT_SCOPES.includes(scope);
    if (!meta) {
      const fix = addon
        ? 'It comes with an add-on; update or reinstall that add-on.'
        : core
          ? 'Restore it with Required Pages Sync, or remove it from the consent documents setting.'
          : 'Restore it with Required Pages Sync.';
      logger.warn(`[ConsentManager] No '${id}' page${whose}: nobody is asked to accept it. ${addon ? "Restore it (Admin → Required Pages Sync restores core's pages only; update or reinstall the add-on) or remove it from the add-on's registration" : core ? `Restore it (Admin → Required Pages Sync) or remove it from ${CONSENT_DOCUMENTS_KEY}` : 'Restore it (Admin → Required Pages Sync)'}`);
      this.problems.set(id, { text: `The '${id}' page is missing, so nobody is asked to accept it. ${fix}`, setting: core, fix: addon ? undefined : SYNC_FIX });
      return null;
    }
    const version = versionOf(meta['version']);
    if (!version) {
      logger.warn(`[ConsentManager] The '${id}' page${whose} has no version in its front matter, so nobody is asked to accept it. Add a version: to its front matter`);
      const fix = addon
        ? 'It comes with an add-on; update or reinstall that add-on.'
        : core
          ? 'Open this page in the raw editor and add the line version: 1 at the top, between the --- lines, so the site knows which version of the page people have accepted.'
          : 'Restore it with Required Pages Sync.';
      // #2385: the ordinary editor has no version field, and Required Pages Sync does not add one to a page the site already holds.
      // Only the raw editor can set it. It needs the page-raw-edit permission; without it the editor opens read-only.
      const edit = { fixUrl: `/admin/edit-raw/${encodeURIComponent(id)}`, fixLabel: `Open the '${id}' page in the raw editor` };
      this.problems.set(id, { text: `The '${id}' page has no version number, so nobody is asked to accept it. ${fix}`, setting: false, fix: addon ? undefined : core ? edit : SYNC_FIX });
      return null;
    }
    this.problems.delete(id);
    return {
      id,
      scope,
      title: typeof meta['title'] === 'string' && meta['title'] ? meta['title'] : id,
      version,
      effective: effectiveOf(meta['effective'])
    };
  }

  /** Needs attention while any document cannot be asked for; ready again once none is (warn, never force). */
  private reportProblems(): void {
    const all = [...this.problems.values()];
    const reason = all.length > 0 ? all.map((p) => p.text).join(' ') : null;
    if (reason === this.attentionReason) return;
    // A missing page is restored by Required Pages Sync and a core page with no version is edited; an add-on's are neither, so with only add-on problems there is no link.
    // One link: the first problem's. Once it is fixed the next shows.
    // The setting is named only when a core page is missing; the subject pages' documents are fixed, not configured.
    if (reason) this.markNeedsAttention(reason, all.some((p) => p.setting) ? CONSENT_DOCUMENTS_KEY : undefined, all.find((p) => p.fix)?.fix ?? {});
    else if (this.attentionReason) this.markReadyIfDegradedBy(this.attentionReason);
    this.attentionReason = reason;
  }

  /** Read every document once, so a missing one shows on the dashboard from start-up. Called after the required pages are seeded. */
  async checkDocuments(): Promise<void> {
    await this.documents(CORE_CONSENT_SCOPE);
    for (const scope of SUBJECT_CONSENT_SCOPES) await this.documents(scope);
    for (const slug of this.addons.keys()) await this.documents(slug);
  }

  // ── Records ────────────────────────────────────────────────────────────

  /**
   * `username`'s records on their current account, oldest first. A record
   * made on an earlier account of the same name is never theirs (#1937).
   */
  private async recordsOf(username: string): Promise<ConsentRecord[]> {
    if (!this.provider) return [];
    let records = this.cache.get(username);
    if (!records) {
      records = await this.provider.list(username);
      this.cache.set(username, records);
    }
    const account = await this.accountOf(username);
    const created = account?.createdAt;
    return created ? records.filter((r) => !r.account || r.account === created) : records;
  }

  /** The acceptances still standing: each `accept` line with no later `withdraw` of the same document, version and subject. */
  private async standingOf(username: string): Promise<ConsentRecord[]> {
    const records = await this.recordsOf(username);
    const same = (a: ConsentRecord, b: ConsentRecord): boolean => a.document === b.document && a.version === b.version && a.subject === b.subject;
    return records.filter((r, i) => r.kind !== 'withdraw' && !records.slice(i + 1).some((w) => w.kind === 'withdraw' && same(w, r)));
  }

  private async accountOf(username: string): Promise<{ username?: string; createdAt?: string; isActive?: boolean } | null> {
    return (await this.engine.getManager<AccountReader>('UserManager')?.getUser(username)) ?? null;
  }

  /**
   * Whether `username` has any record, an acceptance or a withdrawal, in
   * `scope` about `subject` (#2663): a carried-over channel consent applies
   * only to an address with no history, so one turned off stays off.
   */
  async hasRecordAbout(username: string, scope: ConsentScope, subject: string): Promise<boolean> {
    return (await this.recordsOf(username)).some((r) => r.scope === scope && r.subject === subject);
  }

  /**
   * Whether `username` has an acceptance in `scope` about `subject` that is
   * not withdrawn, at any version (#2663): a sign-in address accepted under
   * earlier wording stays a way in until the person answers the new one.
   */
  async standsAbout(username: string, scope: ConsentScope, subject: string): Promise<boolean> {
    return (await this.standingOf(username)).some((r) => r.scope === scope && r.subject === subject);
  }

  /** Whether records can be kept and read: false when there is no usable consent folder. */
  keepsRecords(): boolean {
    return this.provider !== null;
  }

  /**
   * The documents of `scope` that `username` has not accepted at their
   * current version — what they are to be asked. Empty when there is
   * nothing to ask (no documents, or no consent folder).
   *
   * In a scope bound to a subject (#1928, the recovery words) only an
   * acceptance about `subject` counts, and with no subject there is nothing
   * to ask: a user with no recovery words has none to confirm.
   */
  async pendingFor(username: string, scope: ConsentScope = CORE_CONSENT_SCOPE, subject?: string): Promise<ConsentDocument[]> {
    if (!this.provider || !username) return [];
    const bound = SUBJECT_CONSENT_SCOPES.includes(scope);
    if (bound && !subject) return [];
    const docs = await this.documents(scope);
    if (docs.length === 0) return [];
    const records = await this.standingOf(username);
    return docs.filter((d) => !records.some((r) => r.document === d.id && r.version === d.version && (!bound || r.subject === subject)));
  }

  /**
   * "Your consents" for the person `ctx` acts as: each document of core's and
   * of each registered add-on, with their acceptance of the current version
   * (or none) and their latest of any version; and, between them, each
   * channel scope the person has a record in (#2629).
   */
  async statusFor(ctx: ActorContext): Promise<ConsentScopeStatus[]> {
    const records = await this.standingOf(ctx.username);
    const latestOf = (pred: (r: ConsentRecord) => boolean): ConsentRecord | null =>
      [...records].reverse().find(pred) ?? null;
    const out: ConsentScopeStatus[] = [];
    for (const scope of [CORE_CONSENT_SCOPE, ...CHANNEL_CONSENT_SCOPES, ...this.addons.keys()]) {
      if (CHANNEL_CONSENT_SCOPES.includes(scope)) {
        const channel = await this.channelStatus(ctx.username, scope, latestOf);
        if (channel) out.push(channel);
        continue;
      }
      const docs = await this.documents(scope);
      if (docs.length === 0) continue;
      out.push({
        scope,
        statuses: docs.map((document) => ({
          document,
          current: latestOf((r) => r.document === document.id && r.version === document.version),
          latest: latestOf((r) => r.document === document.id)
        }))
      });
    }
    return out;
  }

  /**
   * A channel scope in "Your consents" (#2629): one status per address row the
   * person has a record about, with its withdrawals; null while they have none.
   */
  private async channelStatus(username: string, scope: ConsentScope, latestOf: (pred: (r: ConsentRecord) => boolean) => ConsentRecord | null): Promise<ConsentScopeStatus | null> {
    const records = (await this.recordsOf(username)).filter((r) => r.scope === scope && r.subject);
    const subjects = [...new Set(records.map((r) => r.subject as string))];
    if (subjects.length === 0) return null;
    const [document] = await this.documents(scope);
    if (!document) return null;
    return {
      scope,
      statuses: subjects.map((subject) => ({
        document,
        subject,
        current: latestOf((r) => r.scope === scope && r.subject === subject && r.version === document.version),
        latest: latestOf((r) => r.scope === scope && r.subject === subject),
        withdrawals: records.filter((r) => r.kind === 'withdraw' && r.subject === subject)
      }))
    };
  }

  /**
   * Record that the person `ctx` acts as accepted what they were shown:
   * every document of `scope` they have not accepted at its current version.
   *
   * - Only the person, for themselves: a token, share or proxy is refused, and
   *   there is no way to name anyone else. The person must hold
   *   `profile-manage`, the permission for managing their own account.
   * - `seen` is what they were shown. A pending document missing from it, or
   *   shown at another version, refuses with `ConsentChangedError`, so nobody
   *   is recorded as accepting a version they never saw.
   * - Each acceptance is recorded as `consent-grant` (on-failure refuse)
   *   before it is stored: a failed audit record refuses the acceptance.
   *
   * - In a scope bound to a subject (#1928) the acceptance is about `subject`
   *   (which set of recovery words); it is required there.
   *
   * @param how How they were asked: `sign-up`, `sign-in` or `add-on`; for the
   *   recovery words `store-door`, `reminder` or `new-words`
   * @param subject What the acceptance is about, in a scope bound to one
   * @returns The records written; empty when there was nothing to accept
   */
  async accept(ctx: ActorContext, scope: ConsentScope, seen: ConsentSeen[], how: string, subject?: string): Promise<ConsentRecord[]> {
    if (!this.provider) throw new ConsentRefusedError('Consent records cannot be kept on this site right now');
    const account = await this.ownAccount(ctx, 'accept');
    const bound = SUBJECT_CONSENT_SCOPES.includes(scope);
    if (bound && !subject) throw new ConsentRefusedError(`Nothing to confirm in ${scope}: no subject named`);

    const pending = await this.pendingFor(ctx.username, scope, bound ? subject : undefined);
    for (const doc of pending) {
      if (!seen.some((s) => s.id === doc.id && s.version === doc.version)) {
        throw new ConsentChangedError(`${doc.title} changed (now version ${doc.version}) while you were reading; read it again`);
      }
    }

    return this.appendAcceptances(ctx, ctx.username, account, scope, pending, how, bound ? subject : undefined);
  }

  /**
   * Record, from the start-up backfill of #2721, the sign-in consent a person's
   * own enrolment stood for: they enrolled an email address as a way to approve
   * their sign-ins, in v5.52.0 or v5.52.1, before the enrolment recorded it.
   * The one door where a boot job writes an acceptance for someone, so it is
   * narrow: a boot job with no delegation, the sign-in links scope only, an
   * active account, and only an `email` row that account owns. `accept` still refuses
   * every job. Recorded first, then stored, like `accept`; nothing is written
   * when the row already has an acceptance at the current wording.
   */
  async recordEnrolmentConsent(ctx: ActorContext, username: string, scope: ConsentScope, subject: string, how: string): Promise<ConsentRecord[]> {
    if (!this.provider) throw new ConsentRefusedError('Consent records cannot be kept on this site right now');
    if (!isJobContext(ctx) || ctx.origin !== 'boot' || ctx.viaToken || ctx.viaShare || ctx.viaProxy) {
      throw new ConsentRefusedError('An enrolment consent is backfilled by the start-up job only: not a request, a schedule, a token, a share link or a proxy');
    }
    if (scope !== CHANNEL_SIGNIN_LINK_CONSENT_SCOPE) throw new ConsentRefusedError(`${scope} is not backfilled`);
    const account = await this.accountOf(username);
    if (!account || account.username !== username || account.isActive === false) {
      throw new ConsentRefusedError(`No active account '${username}' to record an acceptance on`, 'no-active-account');
    }
    // The shape of ctx is not proof of who holds it (`systemContext` is public), so the door checks the row itself.
    const row = this.engine.getManager<{ channelAddress?(id: string): { kind: string; username: string } | null }>('AuthManager')?.channelAddress?.(subject);
    if (!row || row.kind !== 'email' || row.username !== username) {
      throw new ConsentRefusedError('The row is not an email address row of that account');
    }
    return this.appendAcceptances(ctx, username, account, scope, await this.pendingFor(username, scope, subject), how, subject);
  }

  /** Audit, then store, one acceptance per document `username` is to be recorded as having accepted; `ctx` is who records it. */
  private async appendAcceptances(
    ctx: ActorContext, username: string, account: { createdAt?: string }, scope: ConsentScope,
    pending: ConsentDocument[], how: string, subject?: string
  ): Promise<ConsentRecord[]> {
    const provider = this.provider;
    if (!provider) throw new ConsentRefusedError('Consent records cannot be kept on this site right now');
    const sink = this.engine.getManager<AuditEventSink>('AuditManager');
    const who = actorOf(ctx);
    const written: ConsentRecord[] = [];
    for (const doc of pending) {
      const record: ConsentRecord = {
        kind: 'accept',
        document: doc.id,
        scope,
        version: doc.version,
        effective: doc.effective,
        acceptedAt: new Date().toISOString(),
        ...(account.createdAt ? { account: account.createdAt } : {}),
        ...(subject ? { subject } : {}),
        context: { by: ctx.username, how, origin: isJobContext(ctx) ? ctx.origin : 'request', ...(ctx.ipAddress ? { ipAddress: ctx.ipAddress } : {}) }
      };
      // Record first, then store: on-failure refuse throws here and nothing is stored.
      await recordAuditEvent(sink, {
        eventType: AUDIT_EVENT.CONSENT_GRANT,
        ...who,
        action: 'consent-grant',
        result: 'success',
        severity: 'low',
        resource: doc.id,
        resourceType: 'consent-document',
        metadata: { ...who.metadata, scope, version: doc.version, effective: doc.effective, how, ...(subject ? { subject } : {}), ...(isJobContext(ctx) ? { account: username } : {}) }
      });
      this.cache.delete(username);
      await provider.append(username, record);
      written.push(record);
    }
    if (written.length > 0) logger.info(`📜 [ConsentManager] ${username} accepted ${written.map((r) => `${r.document} v${r.version}`).join(', ')} (${how})`);
    return written;
  }

  /**
   * The account of the person `ctx` acts as, when they act for themselves:
   * signed in, holding `profile-manage`, not through a token, a share link or
   * a proxy, and not from a job other than their own request. Refuses
   * otherwise. Shared by `accept` and `withdrawOwn`.
   */
  private async ownAccount(ctx: ActorContext, verb: 'accept' | 'withdraw'): Promise<{ username?: string; createdAt?: string; isActive?: boolean }> {
    if (ctx.viaToken || ctx.viaShare || ctx.viaProxy) {
      throw new ConsentRefusedError(`Only the person themselves can ${verb}, signed in: not a token, a share link or someone acting for them`);
    }
    if (isJobContext(ctx) && ctx.origin !== 'request') {
      throw new ConsentRefusedError(`${verb === 'accept' ? 'An acceptance' : 'A withdrawal'} comes from the person, in a request; not from a job`);
    }
    const pdp = this.engine.getManager<{ permits(s: unknown, a: string): Promise<boolean> }>('PolicyDecisionPoint');
    if ((!isJobContext(ctx) && !ctx.isAuthenticated) || !pdp || !(await pdp.permits(ctx, 'profile-manage'))) {
      throw new ConsentRefusedError(`${ctx.username} may not manage their own consents (needs profile-manage)`);
    }
    const account = await this.accountOf(ctx.username);
    if (!account || account.username !== ctx.username || account.isActive === false) {
      throw new ConsentRefusedError(`No active account '${ctx.username}' to record ${verb === 'accept' ? 'an acceptance' : 'a withdrawal'} on`);
    }
    return account;
  }

  /**
   * The person `ctx` acts as withdraws their own consent in a channel scope
   * about `subject` (#2629: turning a purpose off on /profile). The same
   * checks as `accept`, so nobody else can withdraw it for them; then as
   * `withdraw`: recorded first (on-failure refuse), then a `withdraw` line per
   * standing acceptance. Only the channel scopes: core's terms are withdrawn
   * by deleting the account, and the other subject-bound scopes by removing
   * their subject.
   *
   * @param how How, for the record: `profile`
   * @returns The `withdraw` lines written; empty when nothing was standing
   */
  async withdrawOwn(ctx: ActorContext, scope: ConsentScope, subject: string, how: string): Promise<ConsentRecord[]> {
    if (!CHANNEL_CONSENT_SCOPES.includes(scope)) throw new ConsentRefusedError(`${scope} is not withdrawn this way`);
    if (!subject) throw new ConsentRefusedError(`Nothing to withdraw in ${scope}: no subject named`);
    if (!this.provider) throw new ConsentRefusedError('Consent records cannot be kept on this site right now');
    await this.ownAccount(ctx, 'withdraw');
    return this.withdraw(ctx.username, scope, subject, ctx, how);
  }

  /**
   * Withdraw `username`'s acceptances in `scope` about `subject` (#1523 slice
   * 1c, Q5: a remembered browser is withdrawn by removing it). Recorded first
   * as `consent-withdraw` (on-failure refuse: nothing is withdrawn), then a
   * `withdraw` line is appended for each acceptance, so the history keeps
   * both. Called by the code that removed the thing the acceptance was
   * about, which has already decided the caller may; nothing to withdraw is
   * not an error.
   *
   * @param why Why, for the record: `removed`, `expired`, `password-changed`
   * @returns The `withdraw` lines written
   */
  async withdraw(username: string, scope: ConsentScope, subject: string, ctx: ActorContext, why: string): Promise<ConsentRecord[]> {
    if (!this.provider || !subject) return [];
    const standing = (await this.standingOf(username)).filter((r) => r.scope === scope && r.subject === subject);
    if (standing.length === 0) return [];
    const who = actorOf(ctx);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType: AUDIT_EVENT.CONSENT_WITHDRAW,
      ...who,
      action: 'consent-withdraw',
      result: 'success',
      severity: 'low',
      resource: username,
      resourceType: 'account',
      reason: why,
      metadata: { ...who.metadata, account: username, scope, subject, accepted: standing.map((r) => ({ document: r.document, version: r.version, acceptedAt: r.acceptedAt })) }
    });
    const withdrawnAt = new Date().toISOString();
    const written: ConsentRecord[] = [];
    for (const r of standing) {
      const line: ConsentRecord = {
        ...r,
        kind: 'withdraw',
        withdrawnAt,
        context: { by: ctx.username, how: why, origin: isJobContext(ctx) ? ctx.origin : 'request', ...(ctx.ipAddress ? { ipAddress: ctx.ipAddress } : {}) }
      };
      this.cache.delete(username);
      await this.provider.append(username, line);
      written.push(line);
    }
    logger.info(`📜 [ConsentManager] ${username} withdrew ${written.map((r) => `${r.document} v${r.version}`).join(', ')} in ${scope} (${why})`);
    return written;
  }

  /**
   * The account `username` was deleted (`AuthManager.closeAccess`): its
   * records go with it, after `consent-withdraw` names what it had accepted
   * (on-failure refuse: the records stay, and a later account of that name
   * still never inherits them). The audit log keeps the events for its
   * retention window.
   */
  async removeAccount(username: string, ctx: ActorContext): Promise<void> {
    if (!this.provider) return;
    const records = await this.provider.list(username);
    this.cache.delete(username);
    if (records.length === 0) return;
    const who = actorOf(ctx);
    await recordAuditEvent(this.engine.getManager<AuditEventSink>('AuditManager'), {
      eventType: AUDIT_EVENT.CONSENT_WITHDRAW,
      ...who,
      action: 'consent-withdraw',
      result: 'success',
      severity: 'low',
      resource: username,
      resourceType: 'account',
      reason: 'account-deleted',
      // #2629: each entry names its scope and, in a scope bound to one, its subject (a channel consent's address row).
      metadata: { ...who.metadata, account: username, accepted: records.map((r) => ({ document: r.document, scope: r.scope, version: r.version, acceptedAt: r.acceptedAt, ...(r.subject ? { subject: r.subject } : {}) })) }
    });
    await this.provider.remove(username);
  }
}

export default ConsentManager;
