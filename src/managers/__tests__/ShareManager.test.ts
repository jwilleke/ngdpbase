/**
 * ShareManager tests (#855 — epic #842 slice 4).
 *
 * Covers:
 * - initialize(): enabled default, disabled via config, loads persisted shares
 * - issue(): token shape, TTL → expiresAt mapping, persistence, audit, invalid ttl
 * - validate(): live scope; null for unknown / revoked / expired / disabled
 * - revoke(): revokedAt set + persisted + audited; idempotence
 * - list(): owner filter, admin all, newest-first sort
 * - persistence: reload across instances, corrupt/incomplete files skipped
 * - recordAccess()/shutdown(): aggregated share-access audit rows, never per-view
 * - resolveScope(): keyword evaluation with every decision-1/3 exclusion
 *
 * Teardown removes ONLY the per-test mkdtemp directory (repo test-safety rule).
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import ShareManager, { OWNER_ONLY_KEYWORD } from '../ShareManager';
import type { VaultShareScope } from '../../types/Share';
import { newLinkKeyPair, openLockbox } from '../../utils/shareLockbox';
import logger from '../../utils/logger';
import { jobContextFromSystem } from '../../context/JobContext';
import { decisionSubject } from '../../context/ActorContext';
import type { WikiEngine } from '../../types/WikiEngine';
import type { ShareRecord } from '../../types/Share';

let tmpDir: string;
let shareEnabled: boolean;
let auditEvents: Array<Record<string, unknown>>;

/** #2117: `ngdpbase.share.public-base-url` and the site's base URL, per test. */
let publicBaseUrl: unknown;
let siteBaseUrl: string;

const mockConfigManager = {
  getProperty: vi.fn((key: string, dv: unknown) => {
    if (key === 'ngdpbase.share.enabled') return shareEnabled;
    if (key === 'ngdpbase.share.public-base-url') return publicBaseUrl;
    return dv;
  }),
  getBaseURL: vi.fn(() => siteBaseUrl),
  getResolvedDataPath: vi.fn(() => tmpDir)
};

const mockAuditManager = {
  logAuditEvent: vi.fn(async (e: Record<string, unknown>) => {
    auditEvents.push(e);
    return 'evt';
  }),
  // #1202: share-create and share-revoke are critical, and recordAuditEvent
  // refuses a critical event on a sink that cannot flush.
  flushAuditQueue: vi.fn(async () => undefined)
};

type MediaLike = {
  id: string;
  filePath: string;
  mimeType?: string;
  metadata?: { keywords?: unknown };
};

let mediaItems: MediaLike[];
const mockMediaManager = {
  listByKeyword: vi.fn(async () => mediaItems)
};

let searchResults: Array<Record<string, unknown>>;
const mockSearchManager = {
  searchByUserKeywords: vi.fn(async () => searchResults)
};

let pageMetas: Record<string, Record<string, unknown> | null>;
let vaultPages: Array<{ name: string; title: string; uuid: string }>;
let vaultPageBodies: Record<string, { uuid: string; title: string; content: string }>;
const mockPageManager = {
  getPageMetadata: vi.fn(async (name: string) => pageMetas[name] ?? null),
  listVaultPages: vi.fn(async () => vaultPages),
  getPage: vi.fn(async (name: string) => vaultPageBodies[name] ?? null)
};
// #1388: pages render as the link's own subject; the stand-in echoes the text and who rendered it.
const mockRenderingManager = {
  textToHTML: vi.fn(async (ctx: { userContext?: { viaShare?: { id: string } } }, text: string) =>
    `<div data-via="${ctx.userContext?.viaShare ? 'share' : 'other'}">${text}</div>`)
};
let vaultFiles: Record<string, { buffer: Buffer; metadata: Record<string, unknown> }>;
const mockAttachmentManager = {
  getPrivateStoreAttachment: vi.fn(async (id: string) => vaultFiles[id] ?? null)
};

// #1221: issuing checks every delegated action against the issuer's live
// authority. This stand-in answers as the shipped policies do for the roles
// the tests use; `page-delete` is what an editor may not delegate.
const mockUserManager = {
};

// #1431 step 14: decisions are the PDP's.
const mockPolicyDecisionPoint = {
  permits: vi.fn(async (subject: { roles?: string[] }, action: string) => {
    const roles = subject.roles ?? [];
    if (action === 'page-read' || action === 'asset-read') return true;
    if (action === 'page-delete') return roles.includes('admin');
    return roles.includes('admin') || roles.includes('editor');
  }),
  // #1539: asked with a vault — the shipped vault-owner policy grants these there.
  decide: vi.fn(async (subject: { roles?: string[] }, { action, attributes }: { action: string; attributes?: { vault?: string } }) => ({
    permit: attributes?.vault !== undefined
      && (subject.roles ?? []).includes('vault-owner')
      && ['page-read', 'asset-read', 'share-create', 'share-extend', 'share-revoke'].includes(action)
  }))
};

const mockEngine = {
  getManager: vi.fn((name: string) => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: mockConfigManager,
      AuditManager: mockAuditManager,
      UserManager: mockUserManager,
      PolicyDecisionPoint: mockPolicyDecisionPoint,
      MediaManager: mockMediaManager,
      SearchManager: mockSearchManager,
      PageManager: mockPageManager,
      RenderingManager: mockRenderingManager,
      AttachmentManager: mockAttachmentManager
    };
    return managers[name] ?? null;
  })
} as unknown as WikiEngine;

function readShareFile(id: string): ShareRecord {
  return JSON.parse(fs.readFileSync(path.join(tmpDir, `${id}.json`), 'utf-8')) as ShareRecord;
}

/** An editor issuing a share: the roles the shipped policy grants the read-only defaults to. */
const ISSUER = (username: string, roles: string[] = ['editor']) => ({ username, roles, isAuthenticated: true });

describe('ShareManager', () => {
  let sm: ShareManager;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-test-'));
    shareEnabled = true;
    publicBaseUrl = '';
    siteBaseUrl = 'https://site.lan.example.com:3000';
    auditEvents = [];
    mediaItems = [];
    searchResults = [];
    pageMetas = {};
    vaultPages = [];
    vaultPageBodies = {};
    vaultFiles = {};
    sm = new ShareManager(mockEngine);
    await sm.initialize();
  });

  afterEach(() => {
    // Only the per-test mkdtemp dir — never a live data/ tree.
    fs.rmSync(tmpDir, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  describe('initialize() / isEnabled()', () => {
    test('enabled with config true', () => {
      expect(sm.isEnabled()).toBe(true);
    });

    test('disabled when config false', async () => {
      shareEnabled = false;
      const off = new ShareManager(mockEngine);
      await off.initialize();
      expect(off.isEnabled()).toBe(false);
    });

    test('loads persisted shares from disk', async () => {
      const rec: ShareRecord = {
        id: 'pre-1',
        token: 'a'.repeat(64),
        scope: { kind: 'keyword', keyword: 'trip' },
        createdBy: 'alice',
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: null
      };
      fs.writeFileSync(path.join(tmpDir, 'pre-1.json'), JSON.stringify(rec));
      const sm2 = new ShareManager(mockEngine);
      await sm2.initialize();
      expect(sm2.validate(rec.token)).toEqual({ kind: 'keyword', keyword: 'trip' });
      expect(sm2.get('pre-1')?.createdBy).toBe('alice');
    });

    test('skips corrupt and incomplete share files', async () => {
      fs.writeFileSync(path.join(tmpDir, 'bad.json'), '{nope');
      fs.writeFileSync(path.join(tmpDir, 'incomplete.json'), JSON.stringify({ id: 'x' }));
      const sm2 = new ShareManager(mockEngine);
      await sm2.initialize();
      expect(sm2.list()).toHaveLength(0);
    });
  });

  describe('linkBaseUrl() / publicOriginTlsWarning() (#2117)', () => {
    test('without the public base URL, links use the configured base URL', () => {
      expect(sm.linkBaseUrl('http://10.0.0.5:3000')).toBe('https://site.lan.example.com:3000');
    });

    test('without either, links use the request origin', () => {
      siteBaseUrl = '';
      expect(sm.linkBaseUrl('http://10.0.0.5:3000')).toBe('http://10.0.0.5:3000');
    });

    test('with the public base URL set, links use it, with no trailing slash', () => {
      publicBaseUrl = 'https://share.example.com/';
      expect(sm.linkBaseUrl('http://10.0.0.5:3000')).toBe('https://share.example.com');
    });

    test('is read on every call, so a change applies to the next link', () => {
      expect(sm.linkBaseUrl('http://x')).toBe('https://site.lan.example.com:3000');
      publicBaseUrl = 'https://share.example.com';
      expect(sm.linkBaseUrl('http://x')).toBe('https://share.example.com');
    });

    test.each([
      ['not a URL', 'share.example.com'],
      ['another scheme', 'ftp://share.example.com'],
      ['a path', 'https://share.example.com/sub'],
      ['a query', 'https://share.example.com/?a=1'],
      ['credentials', 'https://u:p@share.example.com'],
      ['not a string', 42]
    ])('an invalid value (%s) is ignored and named loudly at startup', async (_why, value) => {
      publicBaseUrl = value;
      const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      const fresh = new ShareManager(mockEngine);
      await fresh.initialize();
      expect(error).toHaveBeenCalledWith(expect.stringContaining('ngdpbase.share.public-base-url'));
      expect(fresh.linkBaseUrl('http://x')).toBe('https://site.lan.example.com:3000');
      error.mockRestore();
    });

    test('a valid or empty value logs no error at startup', async () => {
      const error = vi.spyOn(logger, 'error').mockImplementation(() => logger);
      publicBaseUrl = 'https://share.example.com';
      await new ShareManager(mockEngine).initialize();
      publicBaseUrl = '';
      await new ShareManager(mockEngine).initialize();
      expect(error).not.toHaveBeenCalled();
      error.mockRestore();
    });

    test('warns only when the instance serves HTTPS itself and a public base URL is set', () => {
      expect(sm.publicOriginTlsWarning(true)).toBeNull();
      publicBaseUrl = 'https://share.example.com';
      expect(sm.publicOriginTlsWarning(false)).toBeNull();
      const warning = sm.publicOriginTlsWarning(true);
      expect(warning).toContain('https://share.example.com');
      expect(warning).toContain('must connect to it over https');
      publicBaseUrl = 'nonsense';
      expect(sm.publicOriginTlsWarning(true)).toBeNull();
    });
  });

  describe('issue()', () => {
    test('returns a record with 64-char hex token and persists it', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '7d', ISSUER('alice'));
      expect(rec.token).toMatch(/^[0-9a-f]{64}$/);
      expect(rec.createdBy).toBe('alice');
      expect(readShareFile(rec.id).token).toBe(rec.token);
    });

    test.each([
      ['24h', 24 * 60 * 60 * 1000],
      ['7d', 7 * 24 * 60 * 60 * 1000],
      ['30d', 30 * 24 * 60 * 60 * 1000]
    ] as const)('ttl %s maps to expiresAt offset', async (ttl, ms) => {
      const before = Date.now();
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, ttl, ISSUER('u'));
      const delta = Date.parse(rec.expiresAt as string) - before;
      expect(delta).toBeGreaterThanOrEqual(ms - 5000);
      expect(delta).toBeLessThanOrEqual(ms + 5000);
    });

    test('ttl null means until cancelled (expiresAt null)', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      expect(rec.expiresAt).toBeNull();
    });

    test('rejects an invalid ttl', async () => {
      await expect(
        sm.issue({ kind: 'keyword', keyword: 'k' }, '2h', ISSUER('u'))
      ).rejects.toThrow(/invalid ttl/);
    });

    test('throws when disabled', async () => {
      shareEnabled = false;
      const off = new ShareManager(mockEngine);
      await off.initialize();
      await expect(off.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'))).rejects.toThrow(/disabled/);
    });

    test('audits share-create', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, '24h', ISSUER('alice'));
      const evt = auditEvents.find(e => e.eventType === 'share-create');
      expect(evt).toBeTruthy();
      expect(evt?.resource).toBe(rec.id);
      expect(evt?.user).toBe('alice');
    });
  });

  describe('validate()', () => {
    test('returns scope for a live token', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('u'));
      expect(sm.validate(rec.token)).toEqual({ kind: 'keyword', keyword: 'trip' });
    });

    test('null for unknown token and empty token', () => {
      expect(sm.validate('f'.repeat(64))).toBeNull();
      expect(sm.validate('')).toBeNull();
    });

    test('null for revoked token', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      await sm.revoke(rec.id, ISSUER('u'));
      expect(sm.validate(rec.token)).toBeNull();
    });

    test('null for expired token', async () => {
      const rec: ShareRecord = {
        id: 'exp-1',
        token: 'b'.repeat(64),
        scope: { kind: 'keyword', keyword: 'k' },
        createdBy: 'u',
        createdAt: '2026-01-01T00:00:00.000Z',
        expiresAt: new Date(Date.now() - 1000).toISOString()
      };
      fs.writeFileSync(path.join(tmpDir, 'exp-1.json'), JSON.stringify(rec));
      const sm2 = new ShareManager(mockEngine);
      await sm2.initialize();
      expect(sm2.validate(rec.token)).toBeNull();
    });

    test('null when disabled', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      shareEnabled = false;
      const off = new ShareManager(mockEngine);
      await off.initialize();
      expect(off.validate(rec.token)).toBeNull();
    });
  });

  describe('subjectFor() (#1222)', () => {
    test('a live token resolves to an anonymous subject carrying the delegation', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('jim'));
      const subject = sm.subjectFor(rec.token);
      expect(subject).not.toBeNull();
      expect(subject?.username).toBe('Anonymous');
      expect(subject?.isAuthenticated).toBe(false);
      expect(subject?.roles).toContain('anonymous');
      expect(subject?.viaShare).toEqual({
        id: rec.id,
        issuer: 'jim',
        actions: ['page-read', 'asset-read'],
        resources: [
          { type: 'page', pattern: 'keyword:trip' },
          { type: 'media', pattern: 'keyword:trip' }
        ],
        expiresAt: rec.expiresAt
      });
    });

    test('the grant is a copy — a caller cannot widen the record through it', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, null, ISSUER('jim'));
      const subject = sm.subjectFor(rec.token);
      subject?.viaShare?.actions.push('page-delete');
      expect(sm.get(rec.id)?.actions).toEqual(['page-read', 'asset-read']);
      expect(sm.subjectFor(rec.token)?.viaShare?.actions).toEqual(['page-read', 'asset-read']);
    });

    test('null for unknown, revoked and expired tokens — the same answer validate() gives', async () => {
      expect(sm.subjectFor('f'.repeat(64))).toBeNull();
      expect(sm.subjectFor('')).toBeNull();
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      await sm.revoke(rec.id, ISSUER('u'));
      expect(sm.subjectFor(rec.token)).toBeNull();
    });
  });

  describe('revoke()', () => {
    test('sets revokedAt, persists it, audits, and is idempotent', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      expect(await sm.revoke(rec.id, ISSUER('bob'))).toBe(true);
      expect(typeof readShareFile(rec.id).revokedAt).toBe('string');
      expect(auditEvents.some(e => e.eventType === 'share-revoke' && e.user === 'bob')).toBe(true);
      expect(await sm.revoke(rec.id, ISSUER('bob'))).toBe(false);
    });

    test('false for unknown id', async () => {
      expect(await sm.revoke('nope', ISSUER('u'))).toBe(false);
    });
  });

  // #2521 (slice 2 of #2247): the manager's revoke. The route decides who may
  // ask; the manager records what happened, so the log and the owner's record
  // never have to infer that someone other than the maker ended a link.
  describe('#2521 revoke(id, subject, { asManager })', () => {
    const ADMIN = ISSUER('root', ['admin']);
    const revokeEvents = () => auditEvents.filter((e) => e.eventType === 'share-revoke');
    const meta = (e: Record<string, unknown>) => e.metadata as Record<string, unknown>;

    test('a revoke by a holder is recorded with byManager and sets revokedByManager', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      expect(await sm.revoke(rec.id, ADMIN, { asManager: true })).toBe(true);

      const event = revokeEvents().at(-1);
      expect(event.user).toBe('root');
      expect(meta(event).byManager).toBe(true);
      expect(meta(event).createdBy).toBe('alice');
      expect(readShareFile(rec.id).revokedByManager).toBe(true);
      expect(sm.get(rec.id)?.revokedByManager).toBe(true);
      expect(typeof readShareFile(rec.id).revokedAt).toBe('string');
    });

    test('the stored flag names nobody', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      await sm.revoke(rec.id, ADMIN, { asManager: true });
      expect(JSON.stringify(readShareFile(rec.id))).not.toContain('root');
    });

    test('the maker revoking their own link is not a manager revoke', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      expect(await sm.revoke(rec.id, ISSUER('alice'))).toBe(true);

      const event = revokeEvents().at(-1);
      expect(event.user).toBe('alice');
      expect(meta(event)).not.toHaveProperty('byManager');
      expect(readShareFile(rec.id)).not.toHaveProperty('revokedByManager');
    });

    test('byManager comes from the manager path only: a token acting for the maker is not one', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      const token = { ...ISSUER('alice'), viaToken: { id: 'tok-1' } } as unknown;
      expect(await sm.revoke(rec.id, token)).toBe(true);

      const event = revokeEvents().at(-1);
      expect(event.user).toBe('alice');
      expect(meta(event)).not.toHaveProperty('byManager');
      expect(readShareFile(rec.id)).not.toHaveProperty('revokedByManager');
    });

    test('a job or system context revokes too, and the audit row names its principal', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      const job = jobContextFromSystem('system', 'account closed');
      expect(await sm.revoke(rec.id, job)).toBe(true);

      const event = revokeEvents().at(-1);
      expect(event.user).toBe('system');
      expect(meta(event)).not.toHaveProperty('byManager');
      expect(readShareFile(rec.id)).not.toHaveProperty('revokedByManager');
    });

    test('a manager revoke whose audit record cannot be written leaves the link live and unflagged', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      mockAuditManager.logAuditEvent.mockRejectedValueOnce(new Error('disk full'));

      await expect(sm.revoke(rec.id, ADMIN, { asManager: true })).rejects.toThrow(/disk full/);

      expect(sm.validate(rec.token)).not.toBeNull();
      expect(sm.get(rec.id)?.revokedByManager).toBeUndefined();
      expect(sm.get(rec.id)?.revokedAt).toBeUndefined();
    });

    test('a second revoke of the same link changes nothing, whoever asks', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('alice'));
      await sm.revoke(rec.id, ISSUER('alice'));
      const before = revokeEvents().length;

      expect(await sm.revoke(rec.id, ADMIN, { asManager: true })).toBe(false);

      expect(revokeEvents()).toHaveLength(before);
      expect(readShareFile(rec.id)).not.toHaveProperty('revokedByManager');
    });
  });

  describe('list() / get()', () => {
    test('filters by owner and sorts newest first', async () => {
      const a = await sm.issue({ kind: 'keyword', keyword: 'a' }, null, ISSUER('alice'));
      const b = await sm.issue({ kind: 'keyword', keyword: 'b' }, null, ISSUER('bob'));
      // Force distinct createdAt ordering
      const bFile = readShareFile(b.id);
      bFile.createdAt = '2030-01-01T00:00:00.000Z';
      fs.writeFileSync(path.join(tmpDir, `${b.id}.json`), JSON.stringify(bFile));
      const sm2 = new ShareManager(mockEngine);
      await sm2.initialize();

      expect(sm2.list('alice').map(r => r.id)).toEqual([a.id]);
      expect(sm2.list().map(r => r.id)).toEqual([b.id, a.id]);
      expect(sm2.list('nobody')).toHaveLength(0);
      expect(sm2.get(a.id)?.createdBy).toBe('alice');
      expect(sm2.get('nope')).toBeNull();
    });

    test('includes revoked records (retained for audit)', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      await sm.revoke(rec.id, ISSUER('u'));
      expect(sm.list('u')).toHaveLength(1);
    });
  });

  describe('recordAccess() / shutdown() aggregation (decision 5)', () => {
    test('aggregates hits into ONE share-access audit row on shutdown', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'k' }, null, ISSUER('u'));
      for (let i = 0; i < 5; i++) sm.recordAccess(rec.token);
      expect(auditEvents.filter(e => e.eventType === 'share-access')).toHaveLength(0);

      await sm.shutdown();
      const rows = auditEvents.filter(e => e.eventType === 'share-access');
      expect(rows).toHaveLength(1);
      expect((rows[0]?.metadata as { count: number }).count).toBe(5);
      expect(rows[0]?.resource).toBe(rec.id);
    });

    test('unknown token is a no-op', async () => {
      sm.recordAccess('f'.repeat(64));
      await sm.shutdown();
      expect(auditEvents.filter(e => e.eventType === 'share-access')).toHaveLength(0);
    });
  });

  describe('resolveScope() — keyword kind', () => {
    const scope = { kind: 'keyword', keyword: 'trip' } as const;

    test('returns matching media and pages with listing fields', async () => {
      mediaItems = [{ id: 'm1', filePath: '/x/a.jpg', metadata: { keywords: ['trip'] } }];
      searchResults = [{ name: 'Trip Page', title: 'Trip Page', snippet: 'Once upon a trip...' }];
      pageMetas['Trip Page'] = {
        title: 'Trip Page',
        uuid: 'u-1',
        'user-keywords': ['trip', 'travel'],
        'system-category': 'general',
        lastModified: '2026-07-01T00:00:00.000Z'
      };

      const r = await sm.resolveScope(scope);
      expect(r.media.map(m => m.id)).toEqual(['m1']);
      expect(r.pages).toEqual([{
        name: 'Trip Page',
        title: 'Trip Page',
        uuid: 'u-1',
        category: 'general',
        keywords: ['trip', 'travel'],
        excerpt: 'Once upon a trip...',
        lastModified: '2026-07-01T00:00:00.000Z'
      }]);
    });

    test('excludes media carrying the owner-only keyword (decision 1)', async () => {
      mediaItems = [
        { id: 'm1', filePath: '/x/a.jpg', metadata: { keywords: ['trip', OWNER_ONLY_KEYWORD] } },
        { id: 'm2', filePath: '/x/b.jpg', metadata: { keywords: ['trip'] } }
      ];
      const r = await sm.resolveScope(scope);
      expect(r.media.map(m => m.id)).toEqual(['m2']);
    });

    test('any written form of owner-only excludes — fail closed (#1469)', async () => {
      mediaItems = [
        { id: 'm1', filePath: '/x/a.jpg', metadata: { keywords: ['trip', 'Owner-Only'] } },
        { id: 'm2', filePath: '/x/b.jpg', metadata: { keywords: ['trip', 'owner only'] } },
        { id: 'm3', filePath: '/x/c.jpg', metadata: { keywords: ['trip'] } }
      ];
      const r = await sm.resolveScope(scope);
      expect(r.media.map(m => m.id)).toEqual(['m3']);
    });

    test('normalizes a scalar string keywords field', async () => {
      mediaItems = [{ id: 'm1', filePath: '/x/a.jpg', metadata: { keywords: OWNER_ONLY_KEYWORD } }];
      const r = await sm.resolveScope(scope);
      expect(r.media).toHaveLength(0);
    });

    test('excludes private, audience-restricted and owner-only pages (decisions 1+3); access is not read (#2255)', async () => {
      searchResults = [
        { name: 'P-private' },
        { name: 'P-audience' },
        { name: 'P-access' },
        { name: 'P-owneronly' },
        { name: 'P-ownerlabel' },
        { name: 'P-ok', title: 'OK' }
      ];
      pageMetas['P-private'] = { title: 'x', uuid: '1', private: true };
      pageMetas['P-audience'] = { title: 'x', uuid: '2', audience: ['family'] };
      pageMetas['P-access'] = { title: 'x', uuid: '3', access: { view: ['editors'] } };
      pageMetas['P-owneronly'] = { title: 'x', uuid: '4', 'user-keywords': [OWNER_ONLY_KEYWORD] };
      // #1469: the label form excludes too.
      pageMetas['P-ownerlabel'] = { title: 'x', uuid: '6', 'user-keywords': ['Owner-Only'] };
      pageMetas['P-ok'] = { title: 'OK', uuid: '5' };

      const r = await sm.resolveScope(scope);
      expect(r.pages.map(p => p.name)).toEqual(['P-access', 'P-ok']);
    });

    test('excludes pages whose metadata is unresolvable', async () => {
      searchResults = [{ name: 'Ghost' }];
      const r = await sm.resolveScope(scope);
      expect(r.pages).toHaveLength(0);
    });

    test('empty results when MediaManager and SearchManager are unavailable', async () => {
      const bareEngine = {
        getManager: vi.fn((name: string) =>
          name === 'ConfigurationManager' ? mockConfigManager : null
        )
      } as unknown as WikiEngine;
      const bare = new ShareManager(bareEngine);
      await bare.initialize();
      const r = await bare.resolveScope(scope);
      expect(r).toEqual({ media: [], pages: [] });
    });
  });

  describe('#1202 share-create and share-revoke are critical', () => {
    // The action must not complete unless the record does. Sabotage: put the
    // persist back above the audit in issue(), or wrap audit() in try/catch,
    // and these go red.
    test('a share whose audit record cannot be written is refused and does not exist', async () => {
      mockAuditManager.logAuditEvent.mockRejectedValueOnce(new Error('disk full'));

      await expect(sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('alice'))).rejects.toThrow(/disk full/);

      expect(sm.list()).toHaveLength(0);
      // Nothing persisted anywhere under the data folder.
      const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true })
        .flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : [path.join(dir, e.name)]));
      expect(files(tmpDir)).toHaveLength(0);
    });

    test('a revoke whose audit record cannot be written leaves the share live', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('alice'));
      mockAuditManager.logAuditEvent.mockRejectedValueOnce(new Error('disk full'));

      await expect(sm.revoke(rec.id, ISSUER('bob'))).rejects.toThrow(/disk full/);

      expect(sm.validate(rec.token)).not.toBeNull();
      expect(sm.get(rec.id)?.revokedAt).toBeUndefined();
    });

    test('the record is written before the share exists', async () => {
      let sharesAtAuditTime = -1;
      mockAuditManager.logAuditEvent.mockImplementationOnce(async (e: Record<string, unknown>) => {
        sharesAtAuditTime = sm.list().length;
        auditEvents.push(e);
        return 'evt';
      });

      await sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('alice'));

      expect(sharesAtAuditTime).toBe(0);
      expect(sm.list()).toHaveLength(1);
    });
  });

  describe('#1221 a share says what it delegates, never more than the issuer holds', () => {
    test('the defaults are read-only over the keyword, on the record and in the audit', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '7d', ISSUER('alice'));
      expect(rec.actions).toEqual(['page-read', 'asset-read']);
      expect(rec.resources).toEqual([{ type: 'page', pattern: 'keyword:trip' }, { type: 'media', pattern: 'keyword:trip' }]);
      expect(rec.createdBy).toBe('alice');
      const evt = auditEvents.find((e) => e.eventType === 'share-create') as { metadata: Record<string, unknown> };
      expect(evt.metadata.actions).toEqual(['page-read', 'asset-read']);
      expect(evt.metadata.resources).toEqual(rec.resources);
    });

    test('an action the issuer does not hold is refused, not trimmed', async () => {
      // Sabotage: filter the unheld actions out instead of throwing, and this
      // goes red — a share the issuer did not describe must not exist.
      await expect(sm.issue({ kind: 'keyword', keyword: 'trip' }, '7d', ISSUER('ed'), { actions: ['page-read', 'page-delete'] }))
        .rejects.toThrow(/does not hold 'page-delete'/);
      expect(sm.list()).toEqual([]);
      expect(auditEvents.find((e) => e.eventType === 'share-create')).toBeUndefined();
    });

    test('an issuer who holds the action may delegate it', async () => {
      const rec = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '7d', ISSUER('root', ['admin']), { actions: ['page-read', 'page-delete'] });
      expect(rec.actions).toEqual(['page-read', 'page-delete']);
    });

    test('a share needs an issuer', async () => {
      await expect(sm.issue({ kind: 'keyword', keyword: 'trip' }, '7d', {})).rejects.toThrow(/needs an issuer/);
    });

    test('a record written before #1221 loads as the read-only delegation it was, and the file is upgraded', async () => {
      const old = { id: 'old-1', token: 'c'.repeat(64), scope: { kind: 'keyword', keyword: 'trip' }, createdBy: 'alice', createdAt: '2026-08-01T00:00:00.000Z', expiresAt: null };
      // Write where the manager reads: its own resolved directory.
      const dir = (sm as unknown as { sharesDir: string }).sharesDir;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'old-1.json'), JSON.stringify(old));

      const sm2 = new ShareManager(mockEngine);
      await sm2.initialize();

      const loaded = sm2.get('old-1');
      expect(loaded?.actions).toEqual(['page-read', 'asset-read']);
      expect(loaded?.resources).toEqual([{ type: 'page', pattern: 'keyword:trip' }, { type: 'media', pattern: 'keyword:trip' }]);
      const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'old-1.json'), 'utf8')) as { actions?: string[] };
      expect(onDisk.actions).toEqual(['page-read', 'asset-read']);
    });
  });

  // #1388: links to a vault's content.
  describe('vault links (#1388)', () => {
    const JIM = ISSUER('jim', ['reader', 'vault-owner']);
    const vault = (pages: string[] | null = null): VaultShareScope => ({ kind: 'vault', owner: 'jim', vault: 'journal', pages });
    const HOUR = 60 * 60 * 1000;

    test('the owner needs share-create to issue and share-extend to extend, in the vault — vault-owner (#1539, #1638)', async () => {
      await expect(sm.issueVaultShare(vault(), 24, ISSUER('jim', ['editor']))).rejects.toThrow(/share-create/);
      const record = await sm.issueVaultShare(vault(), 24, JIM);
      await expect(sm.extend(record.id, 1, ISSUER('jim', ['editor']))).rejects.toThrow(/share-extend/);
    });

    test('only the vault\'s owner can issue one, whatever the role', async () => {
      await expect(sm.issueVaultShare(vault(), 24, ISSUER('admin', ['admin']))).rejects.toThrow(/only a vault's owner/);
      const record = await sm.issueVaultShare(vault(), 24, JIM);
      expect(record.createdBy).toBe('jim');
      expect(record.resources).toEqual([{ type: 'page', pattern: 'vault:jim/journal' }]);
    });

    test('the generic door refuses a vault scope', async () => {
      await expect(sm.issue(vault(), '24h', JIM)).rejects.toThrow(/issueVaultShare/);
    });

    test('a link to chosen pages names each page by uuid', async () => {
      const record = await sm.issueVaultShare(vault(['u1', 'u2', 'u1']), 24, JIM);
      expect(record.resources).toEqual([
        { type: 'page', pattern: 'vault-page:jim/journal/u1' },
        { type: 'page', pattern: 'vault-page:jim/journal/u2' }
      ]);
      await expect(sm.issueVaultShare(vault([]), 24, JIM)).rejects.toThrow(/at least one page/);
    });

    test('a new link lasts at most the vault\'s maximum, 15 days by default, and always expires', async () => {
      await expect(sm.issueVaultShare(vault(), 15 * 24 + 1, JIM)).rejects.toThrow(/at most 360 hours/);
      await expect(sm.issueVaultShare(vault(), 0, JIM)).rejects.toThrow();
      const record = await sm.issueVaultShare(vault(), 15 * 24, JIM);
      expect(Date.parse(record.expiresAt ?? '') - Date.parse(record.createdAt)).toBeCloseTo(15 * 24 * HOUR, -3);
    });

    test('its issuer can extend a live link by up to 24 hours, past the maximum', async () => {
      const record = await sm.issueVaultShare(vault(), 15 * 24, JIM);
      const before = Date.parse(record.expiresAt ?? '');
      const after = await sm.extend(record.id, 24, JIM);
      expect(Date.parse(after ?? '') - before).toBe(24 * HOUR);
      expect(readShareFile(record.id).expiresAt).toBe(after);
      expect(auditEvents.some((e) => e.eventType === 'share-extend' && e.resource === record.id)).toBe(true);
      await expect(sm.extend(record.id, 25, JIM)).rejects.toThrow(/at most 24 hours/);
    });

    test('nobody else extends it, and a revoked link is not extended', async () => {
      const record = await sm.issueVaultShare(vault(), 24, JIM);
      expect(await sm.extend(record.id, 1, ISSUER('admin', ['admin']))).toBeNull();
      await sm.revoke(record.id, ISSUER('jim'));
      expect(await sm.extend(record.id, 1, JIM)).toBeNull();
    });

    test('its scope lists the vault\'s current pages, or only the chosen ones', async () => {
      vaultPages = [
        { name: 'vaults/jim/journal/B', title: 'B', uuid: 'u2' },
        { name: 'vaults/jim/journal/A', title: 'A', uuid: 'u1' }
      ];
      const whole = await sm.resolveScope(vault(), {});
      expect(whole.pages.map((p) => p.uuid)).toEqual(['u1', 'u2']);
      const chosen = await sm.resolveScope(vault(['u2']), {});
      expect(chosen.pages.map((p) => p.uuid)).toEqual(['u2']);
    });

    test('a label is kept for the owner, trimmed and capped, and never reaches the audit record', async () => {
      const record = await sm.issueVaultShare(vault(), 24, JIM, { label: `  For Dr Smith ${'x'.repeat(200)}` });
      expect(record.label).toBe(`For Dr Smith ${'x'.repeat(200)}`.slice(0, 100));
      expect(readShareFile(record.id).label).toBe(record.label);
      expect(JSON.stringify(auditEvents)).not.toContain('For Dr Smith');
    });

    test('the owner sees each visit, newest first, and how many there have been', async () => {
      const record = await sm.issueVaultShare(vault(), 24, JIM);
      await sm.recordVaultVisit(record.token, { list: true });
      await sm.recordVaultVisit(record.token, { page: 'u1' });
      const onDisk = readShareFile(record.id);
      expect(onDisk.visitCount).toBe(2);
      expect(onDisk.visits?.map((v) => v.page ?? (v.list ? 'list' : ''))).toEqual(['u1', 'list']);
    });

    test('a link\'s token never reaches a log line or an audit record (yourphr#462)', async () => {
      const lines: string[] = [];
      const capture = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
      const spies = (['info', 'warn', 'error', 'debug'] as const).map((level) => vi.spyOn(logger, level).mockImplementation(capture));
      try {
        const vaultLink = await sm.issueVaultShare(vault(), 24, JIM, { label: 'x' });
        const keywordLink = await sm.issue({ kind: 'keyword', keyword: 'trip' }, '24h', ISSUER('alice'));
        await sm.recordVaultVisit(vaultLink.token, { page: 'u1' });
        sm.recordAccess(keywordLink.token);
        await sm.extend(vaultLink.id, 1, JIM);
        await sm.revoke(vaultLink.id, ISSUER('jim'));
        await sm.revoke(keywordLink.id, ISSUER('alice'));
        await sm.shutdown();
        const written = [...lines, JSON.stringify(auditEvents)].join('\n');
        expect(lines.length).toBeGreaterThan(0);
        for (const token of [vaultLink.token, keywordLink.token]) expect(written).not.toContain(token);
      } finally {
        spies.forEach((spy) => spy.mockRestore());
      }
    });

    test('every visit is its own share-access record, naming the page by uuid; keyword links stay batched', async () => {
      const record = await sm.issueVaultShare(vault(), 24, JIM);
      sm.recordAccess(record.token);
      await sm.recordVaultVisit(record.token, { page: 'u1' }, '10.0.0.1');
      await sm.recordVaultVisit(record.token, { file: 'f1' });
      const visits = auditEvents.filter((e) => e.eventType === 'share-access');
      expect(visits).toHaveLength(2);
      expect(visits[0]).toMatchObject({ resource: record.id, ipAddress: '10.0.0.1', metadata: { page: 'u1', vault: 'jim/journal' } });
    });
  });

  // #1388: links to an ENCRYPTED vault — locked copies the server cannot open.
  describe('links to an encrypted vault (#1388)', () => {
    const JIM = ISSUER('jim', ['reader', 'vault-owner']);
    const scope = (pages: string[] | null = null): VaultShareScope => ({ kind: 'vault', owner: 'jim', vault: 'sealed', pages });
    const OWNER_CTX = { username: 'jim', isAuthenticated: true, roles: ['reader'] } as never;
    const open = async (linkKey: string, box: unknown) =>
      JSON.parse(new TextDecoder().decode(await openLockbox(linkKey, box))) as Record<string, unknown>;

    beforeEach(() => {
      // The vault's store.json says it is encrypted; the shares dir stands in for the pages dir here.
      fs.mkdirSync(path.join(tmpDir, 'vaults', 'jim', 'sealed'), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, 'vaults', 'jim', 'sealed', 'store.json'), JSON.stringify({ encrypt: true }));
      vaultPages = [
        { name: 'vaults/jim/sealed/Labs', title: 'Labs', uuid: 'u1' },
        { name: 'vaults/jim/sealed/Notes', title: 'Notes', uuid: 'u2' }
      ];
      vaultPageBodies = {
        'vaults/jim/sealed/Labs': { uuid: 'u1', title: 'Labs', content: 'cholesterol 180 <img src="/attachments/f1.png">' },
        'vaults/jim/sealed/Notes': { uuid: 'u2', title: 'Notes', content: 'private notes' }
      };
      vaultFiles = { 'f1.png': { buffer: Buffer.from('PNGBYTES'), metadata: { name: 'x.png', encodingFormat: 'image/png', store: 'sealed' } } };
    });

    test('a link to an encrypted vault must carry a public key, and one to a plain vault must not', async () => {
      const { publicKey } = await newLinkKeyPair();
      await expect(sm.issueVaultShare(scope(), 24, JIM)).rejects.toThrow(/public half/);
      await expect(sm.issueVaultShare({ ...scope(), vault: 'journal' }, 24, JIM, { lockedFor: publicKey })).rejects.toThrow(/only a link to an encrypted vault/);
      const record = await sm.issueVaultShare(scope(), 24, JIM, { lockedFor: publicKey });
      expect(record.lockedFor).toEqual(publicKey);
    });

    test('the covered pages and their files are locked for the link, rendered as the link\'s subject, and open only with its key', async () => {
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(['u1']), 24, JIM, { lockedFor: link.publicKey });
      expect(await sm.prepareLockboxes(record, OWNER_CTX)).toBe(1);

      const manifest = await open(link.linkKey, sm.getLockbox(record.token, 'manifest'));
      expect(manifest).toEqual({ sharedBy: 'jim', pages: [{ uuid: 'u1', title: 'Labs' }] });
      const page = await open(link.linkKey, sm.getLockbox(record.token, 'pages', 'u1'));
      expect(page.html).toContain('data-via="share"');
      expect(page.html).toContain('lockbox-file:f1.png');
      expect(page.html).not.toContain('/attachments/f1.png');
      const file = await open(link.linkKey, sm.getLockbox(record.token, 'files', 'f1.png'));
      expect(Buffer.from(String(file.data), 'base64').toString()).toBe('PNGBYTES');

      // Nothing on disk is readable without the key, and the uncovered page was never locked.
      const onDisk = fs.readdirSync(path.join(tmpDir, 'lockboxes', record.id), { recursive: true })
        .map((f) => path.join(tmpDir, 'lockboxes', record.id, String(f)))
        .filter((f) => fs.statSync(f).isFile())
        .map((f) => fs.readFileSync(f, 'utf-8')).join('');
      expect(onDisk).not.toContain('cholesterol');
      expect(onDisk).not.toContain('Labs');
      expect(sm.getLockbox(record.token, 'pages', 'u2')).toBeNull();
      const other = await newLinkKeyPair();
      await expect(openLockbox(other.linkKey, sm.getLockbox(record.token, 'manifest') as never)).rejects.toThrow();
    });

    test('the page is rendered as a subject core made, so the page door accepts it (#3116)', async () => {
      // WikiTagHandler hands wikiContext.userContext to PageManager, which decides through decisionSubject
      // and refuses a copy core did not mark. The real decisionSubject stands in for that door here.
      const seen: unknown[] = [];
      mockRenderingManager.textToHTML.mockImplementationOnce(async (ctx: { userContext?: unknown }, text: string) => {
        seen.push(decisionSubject(ctx.userContext as never));
        return `<div data-via="share">${text}</div>`;
      });
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(['u1']), 24, JIM, { lockedFor: link.publicKey });
      await expect(sm.prepareLockboxes(record, OWNER_CTX)).resolves.toBe(1);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ viaShare: { id: record.id } });
    });

    test('a file from another vault is not locked for the link, even if the page points at it', async () => {
      vaultFiles['f1.png'].metadata.store = 'default';
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(['u1']), 24, JIM, { lockedFor: link.publicKey });
      await sm.prepareLockboxes(record, OWNER_CTX);
      expect(sm.getLockbox(record.token, 'files', 'f1.png')).toBeNull();
      const page = await open(link.linkKey, sm.getLockbox(record.token, 'pages', 'u1'));
      expect(page.files).toEqual([]);
    });

    test('a save refreshes a covered page; a new page reaches a whole-vault link; a deleted page leaves it', async () => {
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(), 24, JIM, { lockedFor: link.publicKey });
      await sm.prepareLockboxes(record, OWNER_CTX);

      vaultPageBodies['vaults/jim/sealed/Labs'].content = 'cholesterol 170';
      await sm.refreshLockboxesForPage(OWNER_CTX, { name: 'vaults/jim/sealed/Labs', uuid: 'u1', previousName: 'vaults/jim/sealed/Labs' });
      expect(String((await open(link.linkKey, sm.getLockbox(record.token, 'pages', 'u1'))).html)).toContain('170');

      vaultPages.push({ name: 'vaults/jim/sealed/New', title: 'New', uuid: 'u3' });
      vaultPageBodies['vaults/jim/sealed/New'] = { uuid: 'u3', title: 'New', content: 'added later' };
      await sm.refreshLockboxesForPage(OWNER_CTX, { name: 'vaults/jim/sealed/New', uuid: 'u3', previousName: null });
      expect(sm.getLockbox(record.token, 'pages', 'u3')).not.toBeNull();

      vaultPages = vaultPages.filter((p) => p.uuid !== 'u2');
      await sm.refreshLockboxesForPage(OWNER_CTX, { name: null, uuid: 'u2', previousName: 'vaults/jim/sealed/Notes' });
      expect(sm.getLockbox(record.token, 'pages', 'u2')).toBeNull();
      const manifest = await open(link.linkKey, sm.getLockbox(record.token, 'manifest'));
      expect((manifest.pages as Array<{ uuid: string }>).map((p) => p.uuid).sort()).toEqual(['u1', 'u3']);
    });

    test('a manager revoking it (#2521) needs no key and drops the same lockboxes', async () => {
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(), 24, JIM, { lockedFor: link.publicKey });
      await sm.prepareLockboxes(record, OWNER_CTX);
      expect(await sm.revoke(record.id, ISSUER('root', ['admin']), { asManager: true })).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, 'lockboxes', record.id))).toBe(false);
      expect(sm.getLockbox(record.token, 'manifest')).toBeNull();
      expect(readShareFile(record.id).revokedByManager).toBe(true);
    });

    test('revoking deletes everything locked for the link', async () => {
      const link = await newLinkKeyPair();
      const record = await sm.issueVaultShare(scope(), 24, JIM, { lockedFor: link.publicKey });
      await sm.prepareLockboxes(record, OWNER_CTX);
      expect(fs.existsSync(path.join(tmpDir, 'lockboxes', record.id))).toBe(true);
      await sm.revoke(record.id, ISSUER('jim'));
      expect(fs.existsSync(path.join(tmpDir, 'lockboxes', record.id))).toBe(false);
      expect(sm.getLockbox(record.token, 'manifest')).toBeNull();
    });

    test('a link to a plain vault is not a locked link and has no lockboxes', async () => {
      const record = await sm.issueVaultShare({ ...scope(), vault: 'journal' }, 24, JIM);
      expect(sm.isLockedLink(record.token)).toBe(false);
      expect(sm.getLockbox(record.token, 'manifest')).toBeNull();
    });
  });
});
