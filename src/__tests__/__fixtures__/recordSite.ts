/**
 * A real PageManager over a real versioning provider in a temp directory, with a
 * real PolicyEvaluator, PolicyDecisionPoint and PolicyInformationPoint over the
 * policies a test gives (#3274). For a test of who may read, edit or delete a
 * file record, where a stand-in decider would hide the answer under test.
 *
 * The caller `vi.unmock`s PageManager and the providers, as the page-record
 * tests do, and calls `close()` after each test.
 */
import fs from 'fs-extra';
import { readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import PageManager from '../../managers/PageManager.js';
import PolicyEvaluator from '../../managers/PolicyEvaluator.js';
import PolicyDecisionPoint from '../../security/PolicyDecisionPoint.js';
import PolicyInformationPoint from '../../security/PolicyInformationPoint.js';
import VersioningFileProvider from '../../providers/VersioningFileProvider.js';
import { withWriteDoorAllowing } from './pageWriteDoor.js';

export interface RecordSite {
  pm: PageManager;
  provider: VersioningFileProvider;
  /** The engine's managers, to add a stand-in (`managers.AttachmentManager = ...`) before use. */
  managers: Record<string, unknown>;
  engine: { getManager: (name: string) => unknown };
  /** The pages directory the provider stores into. */
  pagesDir: string;
  /** The temp directory everything is stored under. */
  dir: string;
  /** Removes the temp directory. */
  close: () => Promise<void>;
}

export async function recordSite(policies: unknown[], overrides: Record<string, unknown> = {}): Promise<RecordSite> {
  const testDir = path.join(os.tmpdir(), `record-site-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await fs.ensureDir(testDir);
  // The shipped configuration declares the resource types and permissions policies are written in.
  const shipped = JSON.parse(readFileSync(path.join(process.cwd(), 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
  const props: Record<string, unknown> = {
    ...shipped,
    'ngdpbase.files.storage': 'records',
    'ngdpbase.access.policies': policies,
    'ngdpbase.page.enabled': true,
    'ngdpbase.page.provider.filesystem.storagedir': path.join(testDir, 'pages'),
    'ngdpbase.page.provider.filesystem.requiredpagesdir': path.join(testDir, 'required-pages'),
    'ngdpbase.page.provider.filesystem.encoding': 'utf-8',
    'ngdpbase.page.provider.versioning.indexfile': path.join(testDir, 'data', 'page-index.json'),
    'ngdpbase.page.provider.versioning.maxversions': 50,
    'ngdpbase.page.provider.versioning.checkpointinterval': 10,
    ...overrides
  };
  const config = {
    getProperty: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
    getUnresolvedProperty: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
    getResolvedDataPath: (k: string, d: unknown) => (props[k] !== undefined ? props[k] : d),
    getInstanceDataFolder: () => testDir,
    isInitialized: () => true
  };
  const managers: Record<string, unknown> = {
    ConfigurationManager: config,
    IdentityManager: { usernameOf: async () => 'someone' },
    RenderingManager: { getReferringPages: () => [], removePageFromLinkGraph: () => {}, addPageToCache: () => {}, updatePageInLinkGraph: () => {} },
    SearchManager: { updatePageInIndex: async () => {}, removePageFromIndex: async () => {} },
    AttachmentManager: { syncPageMentions: async () => {} },
    AssetManager: { syncPageAssets: async () => {} },
    CacheManager: { isInitialized: () => true, bump: async () => 'v2' },
    ValidationManager: { getCategoryStored: () => null, checkConflicts: async () => ({ hasConflict: false }), sanitizeMetadata: (m: unknown) => m },
    AuditManager: { logAuditEvent: async () => 'id' }
  };
  const engine = { getManager: withWriteDoorAllowing((name: string) => managers[name] ?? null) };
  const evaluator = new PolicyEvaluator(engine as never);
  const pdp = new PolicyDecisionPoint(engine as never);
  managers.PolicyEvaluator = evaluator;
  managers.PolicyDecisionPoint = pdp;
  await evaluator.initialize();
  const pip = new PolicyInformationPoint(engine as never);
  await pip.initialize();
  managers.PolicyInformationPoint = pip;
  const provider = new VersioningFileProvider(engine as never);
  await provider.initialize();
  const pm = new PageManager(engine as never);
  pm.__setProviderForTest(provider as never);
  managers.PageManager = pm;
  return { pm, provider, managers, engine, pagesDir: path.join(testDir, 'pages'), dir: testDir, close: () => fs.remove(testDir) };
}
