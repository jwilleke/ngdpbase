/**
 * #3274: a file record goes through the page door's permission walk. A real
 * PageManager and versioning provider on a temp directory, with a real
 * PolicyEvaluator, PolicyDecisionPoint and PolicyInformationPoint over policies
 * that pair page-X with asset-X.
 *
 * Before the walk, `getFileRecord` and `getAllRecords` returned bytes and the
 * whole public listing to any caller: eve read molly's public file.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import fs from 'fs-extra';
import path from 'path';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import type PageManager from '../PageManager';
import type VersioningFileProvider from '../../providers/VersioningFileProvider';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const ADMIN = markSubject({ username: 'admin', isAuthenticated: true }) as never;
const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true })) as never;
const MOLLY = user('molly', ['rd', 'wr', 'dl', 'vault-owner']);
const EVE = user('eve', ['rd', 'vault-owner']);
const EVE_NO_ROLES = user('eve', ['vault-owner']);
const ANON = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false }) as never;
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
const STORE = 'photos';
const place = { owner: 'molly', store: STORE };

const pair = (id: string, role: string, verb: string) => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: [`page-${verb}`, `asset-${verb}`]
});
const POLICIES = [
  pair('r', 'rd', 'read'), pair('w', 'wr', 'edit'), pair('d', 'dl', 'delete'),
  {
    id: 'vo', name: 'vo', priority: 50, effect: 'allow',
    subjects: [{ type: 'role', value: 'vault-owner' }],
    resources: [{ type: 'vault', pattern: '*' }],
    actions: ['page-read', 'page-edit', 'page-delete', 'asset-read', 'asset-edit', 'asset-delete']
  }
];

describe('PageManager file records are walked like pages (#3274)', () => {
  let site: RecordSite;
  let pm: PageManager;
  let provider: VersioningFileProvider;

  beforeEach(async () => {
    site = await recordSite(POLICIES);
    pm = site.pm;
    provider = site.provider;
  });

  afterEach(async () => {
    await site.close();
  });

  const saveFile = (name: string, metadata?: Record<string, unknown>, where?: { owner: string; store: string }, as: ActorContext = ADMIN) =>
    pm.saveFileRecord({ name, bytes: BYTES, encodingFormat: 'application/pdf', metadata, place: where }, as);

  test("eve cannot read molly's public file: getFileRecord answers null, as for a file that is not there", async () => {
    const saved = await saveFile('Lease.pdf', { audience: ['molly'], 'system-category': 'general' });
    expect(await pm.getFileRecord(saved.uuid, EVE)).toBeNull();
    expect(await pm.getFileRecord(saved.uuid, ANON)).toBeNull();
    expect(await pm.getFileRecord('11111111-1111-4111-8111-111111111111', EVE)).toBeNull();
    const back = await pm.getFileRecord(saved.uuid, MOLLY);
    expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
  });

  test('a public file with no audience is read by whoever the policy gives asset-read, and not by anyone else', async () => {
    const saved = await saveFile('Menu.pdf', { 'system-category': 'general' });
    expect(await pm.getFileRecord(saved.uuid, EVE)).not.toBeNull();
    expect(await pm.getFileRecord(saved.uuid, EVE_NO_ROLES)).toBeNull();
    expect(await pm.getFileRecord(saved.uuid, ANON)).toBeNull();
  });

  test('getAllRecords omits what the caller may not read, files and pages alike', async () => {
    await saveFile('Lease.pdf', { audience: ['molly'], 'system-category': 'general' });
    await saveFile('Menu.pdf', { 'system-category': 'general' });
    await provider.savePage('Secret plan', 'text', { title: 'Secret plan', audience: ['molly'], 'system-category': 'general' }, ADMIN);
    await provider.savePage('Open plan', 'text', { title: 'Open plan', 'system-category': 'general' }, ADMIN);
    const titles = async (ctx: ActorContext) => (await pm.getAllRecords(ctx)).map(r => r.title).sort();
    expect(await titles(EVE)).toEqual(['Menu.pdf', 'Open plan']);
    expect(await titles(MOLLY)).toEqual(['Lease.pdf', 'Menu.pdf', 'Open plan', 'Secret plan']);
    expect(await titles(ANON)).toEqual([]);
  });

  test("molly's vault: the owner reads and lists it, eve gets null and an empty list rather than a throw", async () => {
    const saved = await saveFile('Diary Scan.pdf', {}, place, MOLLY);
    expect(await pm.getFileRecord(saved.uuid, MOLLY, place)).not.toBeNull();
    expect((await pm.getAllRecords(MOLLY, place)).map(r => r.title)).toContain('Diary Scan.pdf');
    expect(await pm.getFileRecord(saved.uuid, EVE, place)).toBeNull();
    expect(await pm.getAllRecords(EVE, place)).toEqual([]);
  });

  test('a record whose front matter cannot be read is refused, never allowed by default', async () => {
    const saved = await saveFile('Menu.pdf', { 'system-category': 'general' });
    await fs.remove(path.join(site.pagesDir, `${saved.uuid}.file`));
    expect(await pm.getFileRecord(saved.uuid, EVE)).toBeNull();
  });

  describe('mayActOnFileRecord: the one walk for read, edit and delete', () => {
    test('molly acts in her own vault; eve does not, in either vault', async () => {
      const saved = await saveFile('Diary Scan.pdf', {}, place, MOLLY);
      for (const verb of ['view', 'edit', 'delete'] as const) {
        expect(await pm.mayActOnFileRecord(saved.uuid, verb, MOLLY, place), verb).toBe(true);
        expect(await pm.mayActOnFileRecord(saved.uuid, verb, EVE, place), verb).toBe(false);
      }
    });

    test('a public file is edited and deleted by the policy and the audience, as a page is', async () => {
      const saved = await saveFile('Menu.pdf', { 'system-category': 'general' });
      expect(await pm.mayActOnFileRecord(saved.uuid, 'view', EVE)).toBe(true);
      expect(await pm.mayActOnFileRecord(saved.uuid, 'edit', EVE)).toBe(false);
      expect(await pm.mayActOnFileRecord(saved.uuid, 'edit', MOLLY)).toBe(true);
      expect(await pm.mayActOnFileRecord(saved.uuid, 'delete', MOLLY)).toBe(true);
      const restricted = await saveFile('Plan.pdf', { audience: ['bob'], 'system-category': 'general' });
      expect(await pm.mayActOnFileRecord(restricted.uuid, 'view', MOLLY)).toBe(false);
    });

    test('a record that is not there is refused', async () => {
      expect(await pm.mayActOnFileRecord('11111111-1111-4111-8111-111111111111', 'view', MOLLY)).toBe(false);
    });
  });
});
