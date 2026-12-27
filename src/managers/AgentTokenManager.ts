/**
 * AgentTokenManager — user-delegated agent API tokens (#946).
 *
 * A user mints a short-lived bearer credential for themselves and hands it to
 * an agent. The token is a *delegation of the owner's own authority*: it can
 * never do anything its owner could not already do.
 *
 * Design decisions (recorded on #946):
 *  - **Opaque, not JWT.** A 24-hour credential must be revocable before it
 *    expires; a self-signed JWT cannot be withdrawn.
 *  - **SHA-256, not bcrypt.** The token is 256 bits of uniform randomness, so
 *    there is no dictionary to attack and no work factor is warranted. bcrypt
 *    would only add per-request latency on an endpoint agents hammer.
 *    (Password hashing is a different problem — low-entropy human input.)
 *  - **Persisted, not in-memory.** MagicLinkAuthProvider's in-memory map suits
 *    its 15-minute TTL; at 24 hours a restart would silently invalidate every
 *    live token mid-run.
 *  - **Roles are never stored on the token.** Only `owner` is kept, and
 *    permissions resolve live from the user record at request time — so
 *    demoting or disabling a user immediately weakens every token they hold.
 *  - **Scopes only narrow.** Effective permission is owner ∩ scopes, enforced
 *    live by PolicyInformationPoint and UserManager against `viaToken.scopes`.
 *
 * Store: `<FAST_STORAGE>/tokens/agent-tokens.json`, a map keyed by token id,
 * matching the map-not-array convention of `users.json`.
 *
 * ## Correctness rules this file is built around (#1108)
 *
 * A review of the original implementation found seven defects, all of which
 * came back to three rules that were implied but never stated. They are stated
 * here because each was violated by code that read as though it respected them:
 *
 *  1. **The read path does no disk IO.** `verify()` runs on every agent
 *     request. The original stamped `lastUsedAt` and persisted synchronously —
 *     and `persist()` took a timestamped backup copy first, so authenticating
 *     wrote an unbounded pile of hash-bearing files into the token directory.
 *     `lastUsedAt` is now buffered in memory and flushed by the maintenance
 *     timer; backups are taken only on structural change, and are bounded.
 *  2. **An unreadable date means expired, everywhere.** `Date.parse` returns
 *     `NaN` for a malformed value, and `NaN <= now` and `NaN > now` are *both*
 *     false — so `verify()` read a broken `expiresAt` as "not expired" while
 *     `isLive()` read the same value as "not live". The result was a token that
 *     authenticated forever and appeared in no listing, not even an admin's.
 *     Every expiry comparison now goes through `expiryOf()`, which collapses
 *     unparseable to `-Infinity`: unreadable fails closed.
 *  3. **Nothing hands out a live reference to a stored record.** `verify()`
 *     returned the record straight out of the Map — hash included — and
 *     AgentTokenAuthProvider put its `scopes` array into `req.userContext`,
 *     where the ACL layer treats it as the permission ceiling. Anything
 *     downstream holding that array was editing the store. Every exit from this
 *     class is now a copy via `toPublic()`.
 *
 * ## Extraction note
 *
 * The two namespace-bound values live in `CONFIG_PREFIX` and `TOKEN_PREFIX`
 * below. When this class moves into the shared framework package, those are the
 * parameters a derivative supplies — nothing else in the file names the host.
 */

import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { promises as fs } from 'fs';
import path from 'path';
import BaseManager, { type ManagerStats } from './BaseManager.js';
import type { BackupData } from './BaseManager.js';
import { buildTokenAuditEvent, recordAuditEvent, type AuditEventSink } from '../utils/auditEvents.js';
import { writeFileAtomic } from '../utils/atomicWrite.js';
import logger from '../utils/logger.js';
import type BackgroundJobManager from './BackgroundJobManager.js';
import { EXTEND_PERMISSION, FORBIDDEN_DELEGATED_PREFIX, MINT_PERMISSION, PROXY_GRANT_PERMISSION, lackingScopes, refusedDelegatedScope, requireScopeList } from '../utils/delegation.js';
import type { WikiEngine } from '../types/WikiEngine.js';
import type ConfigurationManager from './ConfigurationManager.js';
import type { PermissionSubject } from './UserManager.js';
import type IdentityManager from './IdentityManager.js';
import { systemContext } from '../context/bootActions.js';
import { effectiveAal } from '../utils/policyAttributes.js';
import { RETIRED_PERMISSIONS } from '../utils/permissionCatalog.js';

/** Configuration namespace. See the extraction note in the file header. */
const CONFIG_PREFIX = 'ngdpbase.auth.agent-token';

/**
 * Prefix — makes a leaked token greppable and scanner-matchable.
 * See the extraction note: a derivative must use its own.
 */
const TOKEN_PREFIX = 'ngdp_at_';
const TOKEN_BYTES = 32;

// What a delegation may never carry is shared with the OIDC provider (#1576).
export { MINT_PERMISSION } from '../utils/delegation.js';

/**
 * Convenience aliases expanded at mint time.
 *
 * Scopes are compared against *action names* (`page-create`, `page-edit`, …)
 * because that is what both permission paths ask for. `page-ingest` reads well
 * in an API call but is not itself an action, so it is expanded and stored in
 * its expanded form — the store always holds real action names.
 *
 * A Map, not an object literal (#1108): scope names arrive from an HTTP body,
 * and a plain object answers `SCOPE_ALIASES['constructor']` with a function
 * inherited from `Object.prototype`. `?? [scope]` never fired for it, and the
 * expansion loop threw `TypeError: function is not iterable` — a user-supplied
 * scope name turning a clean validation error into a 500.
 */
const SCOPE_ALIASES = new Map<string, readonly string[]>([
  ['page-ingest', ['page-create', 'page-edit']],
  // #1638: a retired permission asked for by name mints what it stood for.
  ...RETIRED_PERMISSIONS
]);

/** Expand any aliases and de-duplicate, preserving order. */
function expandScopes(scopes: string[]): string[] {
  const out: string[] = [];
  for (const scope of scopes) {
    for (const expanded of SCOPE_ALIASES.get(scope) ?? [scope]) {
      if (!out.includes(expanded)) out.push(expanded);
    }
  }
  return out;
}

export interface AgentTokenRecord {
  id: string;
  owner: string;
  name: string;
  /** `sha256:<hex>` — never the cleartext */
  hash: string;
  /** Leading characters, kept for display in listings */
  prefix: string;
  scopes: string[];
  createdAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  /**
   * #1762 slice 6: the person who minted it while acting for `owner` under a
   * proxy grant. Absent when the owner minted it themselves.
   */
  approvedBy?: string;
  /** The proxy grant it was minted under. Ending that grant ends this token; it works only while the grant is in force. */
  proxyGrantId?: string;
  /**
   * #2261: the assurance level (1 to 3) of the minting session when the token
   * was made, which is `subject:aal` for every request the token makes. Taken
   * from the session, never from the request, so it cannot exceed it. Absent
   * on a token made before this was stored: its `subject:aal` is missing and a
   * condition on it fails closed.
   */
  aal?: 1 | 2 | 3;
}

/** A record safe to return over the API — no hash. */
export type AgentTokenPublic = Omit<AgentTokenRecord, 'hash'>;

export interface MintResult {
  /** Cleartext token — returned once, never persisted. */
  token: string;
  record: AgentTokenPublic;
}

interface AgentTokenConfig {
  defaultTtlHours: number;
  maxTtlHours: number;
  maxPerUser: number;
  retentionDays: number;
  sweepIntervalSeconds: number;
}

function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`;
}

/** Constant-time compare of two equal-length hash strings. */
function hashEquals(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

/**
 * Expiry as a number, where **unparseable means expired**.
 *
 * The single most important function in this file. `Date.parse('')`,
 * `Date.parse(undefined as never)` and `Date.parse('soon')` all return `NaN`,
 * and every comparison against `NaN` is false — so a naive `<=` reads a broken
 * date as "still valid" and a naive `>` reads the same value as "not live".
 * Collapsing to `-Infinity` makes both readings agree on *expired*, which is
 * the safe direction: the token stops working and stays visible for revocation.
 */
function expiryOf(record: Pick<AgentTokenRecord, 'expiresAt'>): number {
  const parsed = Date.parse(record.expiresAt);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

/**
 * A number from configuration, or the fallback when it is not a usable one.
 *
 * `Number('24h')` is `NaN`, and the original compared `ttl > this.maxTtlHours`
 * directly — so a single typo in a config file did not raise an error, it
 * silently removed the TTL ceiling and let any caller mint a token lasting
 * years. A limit that can be disabled by a typo is not a limit.
 */
function boundedNumber(value: unknown, fallback: number, key: string, min: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min) {
    if (value !== undefined && value !== null) {
      // JSON.stringify, not String(): the value arrives from a config file and
      // may be an object, which stringifies to a useless "[object Object]" in
      // the one message an operator has to diagnose the typo from.
      logger.warn(`[AgentTokenManager] ${key}=${JSON.stringify(value)} is not a number >= ${min} — using ${fallback}`);
    }
    return fallback;
  }
  return n;
}

/**
 * Does this parsed record carry every field the class relies on?
 *
 * The store was previously `JSON.parse`d and cast, so nothing checked it. A
 * record missing `expiresAt` — a hand edit, a bad migration, a partial write
 * from before writes were atomic — became the immortal invisible token
 * described in the file header. Validation is what makes rule 2 enforceable at
 * the boundary rather than defended at each comparison.
 */
function isWellFormed(value: unknown): value is AgentTokenRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const str = (v: unknown): boolean => typeof v === 'string' && v.length > 0;
  const nullableStr = (v: unknown): boolean => v === null || typeof v === 'string';
  return (
    str(r.id) &&
    str(r.owner) &&
    str(r.name) &&
    typeof r.hash === 'string' && r.hash.startsWith('sha256:') &&
    typeof r.prefix === 'string' &&
    Array.isArray(r.scopes) && r.scopes.every(s => typeof s === 'string') &&
    str(r.createdAt) &&
    str(r.expiresAt) && !Number.isNaN(Date.parse(r.expiresAt as string)) &&
    nullableStr(r.lastUsedAt) &&
    nullableStr(r.revokedAt) &&
    nullableStr(r.revokedBy) &&
    (r.approvedBy === undefined || str(r.approvedBy)) &&
    (r.proxyGrantId === undefined || str(r.proxyGrantId))
  );
}

class AgentTokenManager extends BaseManager {
  private storePath = '';
  private tokens: Map<string, AgentTokenRecord> = new Map();

  /**
   * Records that failed validation on load, kept verbatim and written back.
   *
   * They are deliberately NOT in `tokens`, so they authenticate nothing and
   * appear in no listing. But dropping them would rewrite the store without
   * them on the next save — destroying the only evidence that something
   * corrupted the file. Fail closed, keep the evidence, stay up.
   */
  private quarantined: Map<string, unknown> = new Map();

  /** Ids whose `lastUsedAt` has moved in memory but not yet on disk. */
  private dirtyLastUsed: Set<string> = new Set();

  /**
   * Serialises saves. `writeFileAtomic` guarantees no *partial* file, and says
   * so in its own header — it is explicitly not a lock, and two concurrent
   * writers still race for last-writer-wins. This is the queue the page index
   * uses for the same reason.
   */
  private writeQueue: Promise<void> = Promise.resolve();


  private tokenConfig: AgentTokenConfig = {
    defaultTtlHours: 24,
    maxTtlHours: 24,
    maxPerUser: 10,
    retentionDays: 30,
    sweepIntervalSeconds: 60
  };

  constructor(engine: WikiEngine) {
    super(engine);
  }

  async initialize(): Promise<void> {
    const configManager = this.engine.getManager<ConfigurationManager>('ConfigurationManager');
    if (!configManager) {
      throw new Error('AgentTokenManager requires ConfigurationManager');
    }

    // #1110: validate against what a setting MEANS, not a blanket positivity
    // check. An interval or a TTL has no meaningful zero — a zero TTL mints a
    // token already expired, a zero interval is a busy loop. A count or a
    // retention window does: `retention-days: 0` means purge as soon as dead,
    // `max-per-user: 0` means allow none. Rejecting those told the operator
    // their deliberate value "is not a positive number" and silently used the
    // default instead.
    const positive = (key: string, fallback: number): number =>
      boundedNumber(configManager.getProperty(`${CONFIG_PREFIX}.${key}`, fallback), fallback, `${CONFIG_PREFIX}.${key}`, 1);
    const count = (key: string, fallback: number): number =>
      boundedNumber(configManager.getProperty(`${CONFIG_PREFIX}.${key}`, fallback), fallback, `${CONFIG_PREFIX}.${key}`, 0);

    this.tokenConfig = {
      defaultTtlHours: positive('default-ttl-hours', 24),
      maxTtlHours: positive('max-ttl-hours', 24),
      maxPerUser: count('max-per-user', 10),
      retentionDays: count('retention-days', 30),
      sweepIntervalSeconds: positive('sweep-interval-seconds', 60)
    };

    const dir = configManager.getResolvedDataPath(`${CONFIG_PREFIX}.directory`, './data/tokens');
    this.storePath = path.join(dir, 'agent-tokens.json');

    await fs.mkdir(dir, { recursive: true });
    await this.load();
    await this.purgeExpired();
    this.startMaintenance();

    logger.info(`🔑 AgentTokenManager initialized (${this.tokens.size} tokens, ttl≤${this.tokenConfig.maxTtlHours}h)`);
  }

  /**
   * Flush buffered `lastUsedAt` stamps and purge dead records, every
   * `sweep-interval-seconds` — a maintenance job on the scheduler (#1721).
   *
   * Purging used to happen only in `initialize()`, so a server up for months
   * never applied its own retention policy again — the config promised a
   * 30-day window that was only ever honoured at boot.
   */
  private startMaintenance(): void {
    this.engine.getManager<BackgroundJobManager>('BackgroundJobManager')?.registerMaintenance({
      id: 'tokens.maintenance',
      displayName: 'Agent tokens: flush last use, purge expired',
      everyMs: this.tokenConfig.sweepIntervalSeconds * 1000,
      run: async () => {
        await this.flushLastUsed();
        await this.purgeExpired();
      }
    });
  }

  private async load(): Promise<void> {
    let raw: string;
    try {
      raw = await fs.readFile(this.storePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        this.tokens = new Map();
        return;
      }
      // A corrupt store must not silently become an empty one — that would
      // revoke every live token without anyone noticing.
      logger.error(`[AgentTokenManager] Could not read ${this.storePath}:`, err);
      throw err;
    }

    const parsed = JSON.parse(raw) as Record<string, unknown>;
    this.tokens = new Map();
    this.quarantined = new Map();
    for (const [id, record] of Object.entries(parsed)) {
      if (isWellFormed(record)) {
        this.tokens.set(id, record);
      } else {
        this.quarantined.set(id, record);
      }
    }

    if (this.quarantined.size > 0) {
      // Loud, and at error level: a malformed record in a credential store is
      // either corruption or tampering, and both want a human.
      logger.error(
        `[AgentTokenManager] ${this.quarantined.size} malformed record(s) in ${this.storePath} ` +
        `— quarantined (they authenticate nothing and are kept on disk): ${[...this.quarantined.keys()].join(', ')}`
      );
    }
  }

  /**
   * Persist the store atomically, serialised behind the write queue.
   *
   * Quarantined records are written back untouched so a save never destroys
   * evidence of corruption.
   */
  private persist(): Promise<void> {
    const payload = JSON.stringify(
      { ...Object.fromEntries(this.tokens), ...Object.fromEntries(this.quarantined) },
      null,
      2
    );
    // #1110: the caller sees its own failure; the QUEUE must not inherit it.
    // `writeQueue = writeQueue.then(fn)` supplies only a fulfilled handler, so
    // one rejection left the stored chain permanently rejected: every later
    // persist chained off it, never ran, and reported the stale original error.
    // One second of a full volume and nothing was written again until restart.
    const next = this.writeQueue.then(() => writeFileAtomic(this.storePath, payload, 'utf8'));
    this.writeQueue = next.catch(() => {});
    return next;
  }

  /**
   * Write out buffered `lastUsedAt` stamps, if any.
   *
   * Public so a caller — a test, or a shutdown path — can make the in-memory
   * stamp durable on demand without waiting for the maintenance tick.
   */
  async flushLastUsed(): Promise<number> {
    if (this.dirtyLastUsed.size === 0) return 0;
    const count = this.dirtyLastUsed.size;
    this.dirtyLastUsed.clear();
    await this.persist();
    return count;
  }

  /**
   * Mint a token for `owner`.
   * @throws Error with a caller-safe message on validation failure.
   */
  /**
   * The audit sink, or null when no AuditManager is registered (#1111).
   *
   * Fire-and-forget with a caught error at the call site: the credential is the
   * product and the log is a record of it, so losing the log is bad but
   * refusing to mint because the log failed is worse.
   */
  private auditSink(): AuditEventSink | null {
    return this.engine.getManager('AuditManager') as AuditEventSink | null;
  }

  /**
   * Mint a token for `subject`, the owner acting through a session (#1178).
   *
   * Takes the subject rather than a username because minting asks a policy
   * question: does the owner hold every scope the token would carry? A scope
   * the owner lacks is inert at use time (effective permission is owner ∩
   * scopes), so refusing it here is honesty rather than security — a token
   * that silently cannot do the thing it names is a support ticket. The
   * refusal names the missing scopes so the caller can act on it.
   *
   * #1762 slice 6: a subject acting for the owner under a proxy grant mints
   * the owner's token. The same `permits` question then asks the proxy
   * ceiling, so every scope must be in the grant, held by the owner and held
   * by the person acting. The token records that person (`approvedBy`) and the
   * grant (`proxyGrantId`); it works only while that grant is in force.
   */
  async mint(
    subject: PermissionSubject,
    name: string,
    scopes: string[],
    ttlHours?: number,
    now: number = Date.now()
  ): Promise<MintResult> {
    const owner = subject?.username;
    if (!owner) throw new Error('owner is required');
    if (!name || !name.trim()) throw new Error('A token name is required');
    const claim = subject.viaProxy;

    const effectiveScopes = expandScopes(requireScopeList(scopes));

    // admin-* is refused outright rather than warned (#946 decision 3).
    // Checked after expansion so an alias can never smuggle one in.
    const forbidden = effectiveScopes.filter(s => s.startsWith(FORBIDDEN_DELEGATED_PREFIX));
    if (forbidden.length > 0) {
      throw new Error(`Tokens cannot carry admin scopes: ${forbidden.join(', ')}`);
    }
    // #1198: a token never mints a token. `token-mint` is the permission to
    // create a standing credential; carried on a token it would let a leaked
    // credential breed. Refused the way admin-* is, after expansion.
    if (effectiveScopes.includes(MINT_PERMISSION)) {
      throw new Error(`Tokens cannot carry ${MINT_PERMISSION}: a token never mints a token`);
    }
    // #1734: nor does it extend one — a leaked token that could lengthen its
    // own life would never expire.
    if (effectiveScopes.includes(EXTEND_PERMISSION)) {
      throw new Error(`Tokens cannot carry ${EXTEND_PERMISSION}: a token never extends a token`);
    }
    // #1762: nor lets anyone act for its owner — a leaked token must not hand
    // the owner's account to someone else.
    if (effectiveScopes.includes(PROXY_GRANT_PERMISSION)) {
      throw new Error(`Tokens cannot carry ${PROXY_GRANT_PERMISSION}: a token never lets someone act for its owner`);
    }
    // Every other scope the one delegation rule refuses (#1762: vault-proxy,
    // which means something only inside a proxy grant).
    const refused = effectiveScopes.map(refusedDelegatedScope).find((r): r is string => r !== null);
    if (refused) throw new Error(`Tokens cannot carry it: ${refused}`);

    // #1178: every scope must be one the owner holds right now. Asked of the
    // PDP, the same answer the token would get at use time; with no PDP there
    // is no answer, and no answer is a refusal.
    const pdp = this.engine.getManager('PolicyDecisionPoint') as
      { permits(subject: PermissionSubject, action: string): Promise<boolean> } | null;
    if (!pdp) throw new Error('Cannot mint: the owner\'s permissions cannot be verified');
    // #1762 slice 6: minting itself is asked here too, not only at the route,
    // so someone acting for the owner mints only when the grant carries
    // token-mint and both people hold it (the proxy ceiling).
    if (!(await pdp.permits(subject, MINT_PERMISSION))) {
      throw new Error(claim ? `The access ${claim.actor} was given for ${owner} does not include making tokens` : `You do not hold ${MINT_PERMISSION}`);
    }
    const lacking = await lackingScopes(effectiveScopes, scope => pdp.permits(subject, scope));
    if (lacking.length > 0) {
      throw new Error(
        `You do not hold ${lacking.join(', ')}. A token can only carry permissions its owner has, ` +
        'so it would not be able to use ' + (lacking.length === 1 ? 'that scope' : 'those scopes') + '.'
      );
    }

    const ttl = ttlHours ?? this.tokenConfig.defaultTtlHours;
    if (!Number.isFinite(ttl) || ttl <= 0) {
      throw new Error('ttlHours must be a positive number');
    }
    if (ttl > this.tokenConfig.maxTtlHours) {
      throw new Error(`ttlHours exceeds the maximum of ${this.tokenConfig.maxTtlHours}`);
    }

    if (this.listForOwner(owner, now).length >= this.tokenConfig.maxPerUser) {
      throw new Error(`Token limit reached (${this.tokenConfig.maxPerUser} live tokens per user)`);
    }

    const aal = effectiveAal(subject);
    const secret = randomBytes(TOKEN_BYTES).toString('base64url');
    const token = `${TOKEN_PREFIX}${secret}`;
    const id = `tok_${randomBytes(6).toString('hex')}`;

    const record: AgentTokenRecord = {
      id,
      owner,
      name: name.trim(),
      hash: sha256(token),
      prefix: token.slice(0, TOKEN_PREFIX.length + 4),
      scopes: effectiveScopes,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttl * 3_600_000).toISOString(),
      lastUsedAt: null,
      revokedAt: null,
      revokedBy: null,
      ...(claim ? { approvedBy: claim.actor, proxyGrantId: claim.grantId } : {}),
      // #2261: the minting session's level now, capped as a role is; a request cannot name a higher one.
      ...(aal ? { aal } : {})
    };

    // #1121: token-mint is CRITICAL, so the audit is written and flushed BEFORE
    // the token is persisted, and a failure aborts the mint.
    //
    // Ordering is the whole point. Persisting first and auditing after would
    // mean a failed audit throws while the credential is already on disk — a
    // live token the caller believes was never created, which is precisely the
    // failure this rule exists to prevent. Audit-first inverts the residual
    // risk to an audit record for a token that does not exist: a puzzle rather
    // than a vulnerability.
    // #2041: the token's owner is named by identity @id in the record.
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const ownerId = identities
      ? (await identities.identityIdOf(systemContext(this.engine, 'record a token mint: the owner identity @id (#2041)'), owner)) ?? owner
      : owner;
    await recordAuditEvent(
      this.auditSink(),
      buildTokenAuditEvent({
        op: 'mint',
        username: owner,
        ipAddress: subject.ipAddress,
        id,
        owner: ownerId,
        ownerUser: owner,
        name: record.name,
        scopes: record.scopes,
        expiresAt: record.expiresAt,
        ...(aal ? { aal } : {}),
        viaProxy: claim
      }),
      (err) => logger.warn(`[AgentTokenManager] Audit log failed for token-mint of ${id}:`, err)
    );

    this.tokens.set(id, record);
    await this.persist();

    return { token, record: this.toPublic(record) };
  }

  /**
   * Verify a presented cleartext token.
   * Returns a COPY of the record when valid, else null. Buffers `lastUsedAt`.
   *
   * No disk IO: see rule 1 in the file header. The stamp lands in memory and is
   * flushed by the maintenance tick, so a token used a thousand times a minute
   * costs one write, not a thousand writes and a thousand backup files.
   */
  async verify(token: string, now: number = Date.now()): Promise<AgentTokenPublic | null> {
    if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return null;

    const presented = sha256(token);
    let match: AgentTokenRecord | null = null;
    for (const record of this.tokens.values()) {
      if (hashEquals(record.hash, presented)) {
        match = record;
        break;
      }
    }
    if (!match) return null;

    if (match.revokedAt) return null;
    if (expiryOf(match) <= now) return null;
    // #1762 slice 6: minted under a proxy grant that is no longer in force.
    if (!this.approvalInForce(match, now)) return null;

    match.lastUsedAt = new Date(now).toISOString();
    this.dirtyLastUsed.add(match.id);
    return this.toPublic(match);
  }

  /** Live (not expired, not revoked) tokens for an owner. */
  listForOwner(owner: string, now: number = Date.now()): AgentTokenPublic[] {
    return Array.from(this.tokens.values())
      .filter(t => t.owner === owner && this.isLive(t, now))
      .map(t => this.toPublic(t));
  }

  /** Every live token, for admin oversight (#946 open question 1). */
  /**
   * #1006: how many live tokens exist. Never which, and never their values.
   *
   * This manager is the reason the contract is counts-only rather than the
   * `getAll()` originally asked for: it holds bearer credentials, and a
   * generic enumeration on the base class would hand them to the first
   * generic caller. `listAll()` returns `AgentTokenPublic`, which already
   * excludes the secret — this reports its LENGTH and not its contents.
   */
  async getManagerStats(): Promise<ManagerStats> {
    const live = this.listAll().length;
    return { ...(await super.getManagerStats()), count: live, summary: `${live} live token(s)` };
  }

  listAll(now: number = Date.now()): AgentTokenPublic[] {
    return Array.from(this.tokens.values())
      .filter(t => this.isLive(t, now))
      .map(t => this.toPublic(t));
  }

  getById(id: string): AgentTokenPublic | null {
    const record = this.tokens.get(id);
    return record ? this.toPublic(record) : null;
  }

  /**
   * The TTL bounds mint and extend enforce (#3002), so the profile form
   * offers the same ceiling the API accepts. Values are the ones left after
   * this manager's own validation, so a bad config value gives the same
   * fallback here as at mint.
   */
  ttlHoursBounds(): { defaultTtlHours: number; maxTtlHours: number } {
    return {
      defaultTtlHours: this.tokenConfig.defaultTtlHours,
      maxTtlHours: this.tokenConfig.maxTtlHours
    };
  }

  /**
   * A token minted under a proxy grant works only while that grant is in
   * force (#1762 slice 6): ended, past its end date, or proxy access turned
   * off, and the token stops. Asked of AuthManager, which owns the grants; no
   * answer is a refusal. A token its owner minted is not affected.
   */
  private approvalInForce(record: AgentTokenRecord, now: number): boolean {
    if (!record.proxyGrantId) return true;
    const auth = this.engine.getManager<{ liveProxyGrant(grantId: string, now?: number): unknown }>('AuthManager');
    return Boolean(auth?.liveProxyGrant(record.proxyGrantId, now));
  }

  /**
   * Revoke a token. Effective immediately — verify() reads the in-memory store
   * per request, so there is no cache to wait out. `ctx` is who revoked it:
   * under a proxy grant (#1762 slice 6) the record names the represented
   * person and the person acting, and `revokedBy` is the person acting.
   */
  async revoke(id: string, ctx: PermissionSubject, now: number = Date.now()): Promise<boolean> {
    const record = this.tokens.get(id);
    if (!record || record.revokedAt) return false;
    const byUsername = ctx.viaProxy?.actor ?? ctx.username ?? 'system';
    record.revokedAt = new Date(now).toISOString();
    record.revokedBy = byUsername;
    // #1121: critical, and audited before the state reaches disk for the same
    // reason as mint — a revocation the caller is told failed, while the token
    // is in fact revoked, is a different lie but a lie all the same.
    // #2041: the token's owner is named by identity @id in the record.
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const ownerId = identities
      ? (await identities.identityIdOf(systemContext(this.engine, 'record a token revoke: the owner identity @id (#2041)'), record.owner)) ?? record.owner
      : record.owner;
    await recordAuditEvent(
      this.auditSink(),
      buildTokenAuditEvent({
        op: 'revoke',
        username: ctx.username ?? 'system',
        ipAddress: ctx.ipAddress,
        id,
        owner: ownerId,
        ownerUser: record.owner,
        name: record.name,
        revokedBy: byUsername,
        viaProxy: ctx.viaProxy
      }),
      (err) => logger.warn(`[AgentTokenManager] Audit log failed for token-revoke of ${id}:`, err)
    );

    await this.persist();

    logger.info(`[AgentTokenManager] Token ${id} (owner=${record.owner}) revoked by ${byUsername}`);
    return true;
  }

  /**
   * Extend one of the caller's own live tokens (#1734): move its expiry later
   * by `hours` (the maximum when omitted), never beyond now + `max-ttl-hours`.
   * The token string and its scopes do not change, so the agent holding it
   * keeps working without a new hand-over.
   *
   * - Only the token's owner extends it. An admin does not extend someone
   *   else's token: like minting, a token's lifetime traces to the person who
   *   chose to delegate. Returns null for a token that is not the caller's, so
   *   the route answers it as one that does not exist.
   * - The owner must hold `token-extend`, asked of the PDP with the subject the
   *   request carries, so step-up applies and a delegated credential is refused.
   * - An expired or revoked token is not extended: mint a new one.
   *
   * Recorded before the expiry moves, like mint and revoke: `token-extend` is
   * declared on-failure: refuse, so a lifetime change that cannot be audited
   * does not happen.
   *
   * @returns The updated record, or null when the caller has no such token
   * @throws Error with a caller-safe message when the extension is refused
   */
  async extend(
    id: string,
    subject: PermissionSubject,
    hours?: number,
    now: number = Date.now()
  ): Promise<AgentTokenPublic | null> {
    const owner = subject?.username;
    const record = this.tokens.get(id);
    if (!owner || !record || record.owner !== owner) return null;

    const pdp = this.engine.getManager('PolicyDecisionPoint') as
      { permits(subject: PermissionSubject, action: string): Promise<boolean> } | null;
    if (!pdp || !(await pdp.permits(subject, EXTEND_PERMISSION))) {
      throw new Error(`You do not hold ${EXTEND_PERMISSION}`);
    }

    if (!this.isLive(record, now)) {
      throw new Error('An expired or revoked token cannot be extended; mint a new one');
    }

    const add = hours ?? this.tokenConfig.maxTtlHours;
    if (!Number.isFinite(add) || add <= 0) {
      throw new Error('hours must be a positive number');
    }
    if (add > this.tokenConfig.maxTtlHours) {
      throw new Error(`hours exceeds the maximum of ${this.tokenConfig.maxTtlHours}`);
    }

    const previous = expiryOf(record);
    const next = Math.min(previous + add * 3_600_000, now + this.tokenConfig.maxTtlHours * 3_600_000);
    if (next <= previous) {
      throw new Error(`This token already lasts the longest a token may (${this.tokenConfig.maxTtlHours} hours from now)`);
    }
    const expiresAt = new Date(next).toISOString();

    // #2041: the token's owner is named by identity @id in the record.
    const identities = this.engine.getManager<IdentityManager>('IdentityManager');
    const ownerId = identities
      ? (await identities.identityIdOf(systemContext(this.engine, 'record a token extend: the owner identity @id (#2041)'), record.owner)) ?? record.owner
      : record.owner;
    await recordAuditEvent(
      this.auditSink(),
      buildTokenAuditEvent({
        op: 'extend',
        username: owner,
        ipAddress: undefined,
        id,
        owner: ownerId,
        ownerUser: record.owner,
        name: record.name,
        previousExpiresAt: record.expiresAt,
        expiresAt,
        viaToken: subject.viaToken ? { id: subject.viaToken.id, name: subject.viaToken.name } : null,
        viaProxy: subject.viaProxy
      }),
      (err) => logger.warn(`[AgentTokenManager] Audit log failed for token-extend of ${id}:`, err)
    );

    const previousIso = record.expiresAt;
    record.expiresAt = expiresAt;
    try {
      await this.persist();
    } catch (err) {
      record.expiresAt = previousIso;
      throw err;
    }

    logger.info(`[AgentTokenManager] Token ${id} (owner=${owner}) extended from ${previousIso} to ${expiresAt}`);
    return this.toPublic(record);
  }

  /**
   * Drop expired/revoked records past the retention window.
   *
   * The audit log is unaffected — and since #1111 that is true rather than
   * aspirational: `token-mint` and `token-revoke` events outlive the records
   * here, so purging loses the credential and keeps the history of it. Before
   * that, this comment claimed an audit trail that did not exist, which made
   * `retention-days` load-bearing by accident.
   */
  async purgeExpired(now: number = Date.now()): Promise<number> {
    const cutoff = now - this.tokenConfig.retentionDays * 86_400_000;
    let purged = 0;
    for (const [id, record] of this.tokens) {
      const expiry = expiryOf(record);
      const dead = expiry <= now || record.revokedAt !== null;
      if (!dead) continue;
      const revokedAtMs = record.revokedAt ? Date.parse(record.revokedAt) : Number.NaN;
      const deadSince = Number.isNaN(revokedAtMs) ? expiry : revokedAtMs;
      if (deadSince <= cutoff) {
        this.tokens.delete(id);
        this.dirtyLastUsed.delete(id);
        purged++;
      }
    }
    if (purged > 0) {
      await this.persist();
      logger.info(`[AgentTokenManager] Purged ${purged} expired/revoked token record(s)`);
    }
    return purged;
  }

  private isLive(record: AgentTokenRecord, now: number): boolean {
    return record.revokedAt === null && expiryOf(record) > now && this.approvalInForce(record, now);
  }

  /**
   * A copy safe to hand out: no hash, and its own `scopes` array.
   *
   * The array copy is the load-bearing half. `scopes` becomes the permission
   * ceiling in `req.userContext.viaToken`, so sharing the stored array with a
   * caller means anything downstream can widen a token's authority in place.
   */
  private toPublic(record: AgentTokenRecord): AgentTokenPublic {
    const { hash: _hash, ...rest } = record;
    return { ...rest, scopes: [...record.scopes] };
  }

  /**
   * Flush pending stamps. Without this, `lastUsedAt` movement since the
   * last sweep is lost on a clean shutdown. The sweep job itself is stopped
   * by BackgroundJobManager's shutdown handoff (#1721).
   */
  async shutdown(): Promise<void> {
    try {
      await this.flushLastUsed();
    } catch (err) {
      logger.warn('[AgentTokenManager] Could not flush lastUsedAt on shutdown:', err);
    }
    // #1110: flushLastUsed() returns immediately when nothing is dirty, so it
    // never touches the queue. A revoke whose write had not landed was lost on
    // SIGTERM — app.ts awaits engine.shutdown() and then exits — and the token
    // was live again after restart, which is exactly the durability this method
    // claims to provide.
    await this.writeQueue.catch(() => {});
    await super.shutdown();
  }

  async backup(): Promise<BackupData> {
    // Token hashes are deliberately excluded — a backup file should not carry
    // material that can be checked against a presented token. The consequence
    // is stated rather than left to be discovered: this backup CANNOT restore
    // working tokens, and a restore leaves every agent needing a fresh mint.
    //
    // #1111: every record, not `listAll()`. That filters to live tokens, so a
    // token revoked an hour before the backup — the case incident response
    // most wants — was absent, while the comment here claimed to preserve
    // "what existed". The lifecycle is now in the audit log too; this carries
    // the roster so a restored instance can still say what it had.
    return {
      managerName: 'AgentTokenManager',
      timestamp: new Date().toISOString(),
      data: {
        restorable: false,
        count: this.tokens.size,
        tokens: [...this.tokens.values()].map((r) => this.toPublic(r))
      }
    };
  }

  /**
   * Refuse. A token backup carries no hashes, so there is nothing to restore
   * from (#1111).
   *
   * This used to inherit `BaseManager`'s no-op default, which meant
   * `restorable: false` was honoured because nobody had implemented the
   * alternative rather than because anything declined. If someone later wrote a
   * restore from that payload, records would return with NO hash, and whether
   * they failed closed would depend entirely on how `verify()` compares. A
   * refusal that is written down cannot be undone by accident.
   */
  async restore(_backupData: BackupData): Promise<void> {
    throw new Error(
      'AgentTokenManager: agent tokens cannot be restored — the backup excludes hashes by design, ' +
      'so every agent needs a fresh mint after a restore'
    );
  }
}

export default AgentTokenManager;
