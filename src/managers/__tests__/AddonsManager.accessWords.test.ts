/**
 * #1825 slice 3: the words an add-on declares for a person's access view
 * (`ngdpbase.addons.<slug>.access-words` in its config/default-config.json)
 * are read when it loads and offered only for as long as it is running and,
 * if it is per-person, switched on by the viewer. No add-on code is called.
 *
 * Real addon folders in a mkdtemp directory, loaded by the real AddonsManager;
 * configuration and the account store are stand-ins.
 */

import os from 'os';
import path from 'path';
import fs from 'fs-extra';

const KEY = (slug: string) => `ngdpbase.addons.${slug}.access-words`;

describe('AddonsManager — access words (#1825 slice 3)', () => {
  let tmpDir: string;
  let AddonsManager: any;
  let logger: any;
  let declared: Record<string, Record<string, unknown>>;
  let users: Record<string, any>;

  const ENABLED = ['phr', 'phr-x', 'ledger', 'broken', 'solo'];

  const load = async (): Promise<any> => {
    const cm = {
      getProperty: vi.fn((key: string, def: unknown) => {
        if (key === 'ngdpbase.managers.addons-manager.enabled') return true;
        if (key === 'ngdpbase.managers.addons-manager.addons-path') return tmpDir;
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(tmpDir, 'pages');
        if (key === 'ngdpbase.addons') return {};
        if (key === 'ngdpbase.version') return '99.0.0';
        const slug = /^ngdpbase\.addons\.([^.]+)\.enabled$/.exec(key)?.[1];
        if (slug) return ENABLED.includes(slug);
        return def;
      }),
      // As the real one: what each ENABLED add-on's own file declares, nothing for another.
      getAddonDeclaredDefaults: vi.fn((slug: string) => (ENABLED.includes(slug) ? declared[slug] ?? {} : {})),
      setProperty: vi.fn(async () => {}),
      getAllProperties: vi.fn(() => ({})),
      getResolvedDataPath: vi.fn(() => path.join(tmpDir, 'pages')),
      getCustomProperty: vi.fn(() => null),
      setRuntimeProperty: vi.fn()
    };
    const managers: Record<string, unknown> = {
      ConfigurationManager: cm,
      UserManager: { getUser: vi.fn(async (u: string) => users[u]) }
    };
    const manager = new AddonsManager({ getManager: (n: string) => managers[n] ?? null });
    await manager.initialize();
    return manager;
  };

  const writeAddon = async (slug: string, opts: { manifest?: Record<string, unknown>; register?: string } = {}) => {
    const dir = path.join(tmpDir, slug);
    await fs.ensureDir(dir);
    await fs.writeJson(path.join(dir, 'package.json'), { name: slug, version: '1.0.0', ...(opts.manifest ? { ngdpbase: opts.manifest } : {}) });
    await fs.writeFile(path.join(dir, 'index.js'),
      `module.exports = { name: '${slug}', version: '1.0.0', register: ${opts.register ?? 'function () {}'} };\n`);
  };

  const ANN = { username: 'ann', roles: ['reader'], isAuthenticated: true };
  const infos = (): string[] => logger.info.mock.calls.map((c: unknown[]) => String(c[0]));
  const warns = (): string[] => logger.warn.mock.calls.map((c: unknown[]) => String(c[0]));

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'addons-access-words-'));
    declared = {
      phr: { [KEY('phr')]: { 'phr-record-read': 'viewed a lab result', 'phr-record': 'a lab result', 'page-read': 'x', 'phr-x-record': 'taken' } },
      'phr-x': { [KEY('phr-x')]: { 'phr-x-record': 'a record of x' } },
      ledger: { [KEY('ledger')]: { 'ledger-post': 'posted to the ledger' } },
      broken: { [KEY('broken')]: { 'broken-thing': 'should never show' } },
      solo: { [KEY('solo')]: { 'solo-note': 'saw a note' } },
      dormant: { [KEY('dormant')]: { 'dormant-note': 'should never show' } }
    };
    users = { ann: { username: 'ann', isActive: true, preferences: { 'solo.enabled': true } }, bob: { username: 'bob', isActive: true, preferences: {} } };
    vi.resetModules();
    logger = (await import('../../utils/logger')).default;
    for (const level of ['info', 'warn']) logger[level].mockClear();
    const mod = await import('../AddonsManager');
    AddonsManager = mod.default ?? mod;

    await writeAddon('phr');
    await writeAddon('phr-x');
    await writeAddon('ledger');
    await writeAddon('broken', { register: "function () { throw new Error('boom'); }" });
    await writeAddon('solo', { manifest: { perPerson: true } });
    // Installed, but the site has not enabled it.
    await writeAddon('dormant');
  });

  afterEach(async () => {
    await fs.remove(tmpDir).catch(() => {});
  });

  test('a running add-on\'s words are offered, merged with every other running add-on\'s', async () => {
    const manager = await load();
    const words = await manager.accessWordsFor(ANN);
    expect(words.get('phr-record-read')).toBe('viewed a lab result');
    expect(words.get('phr-record')).toBe('a lab result');
    expect(words.get('ledger-post')).toBe('posted to the ledger');
  });

  test('logs the count of words each add-on loaded, and what it refused', async () => {
    await load();
    expect(infos()).toContain('[AddonsManager] access words loaded: addon=phr count=2');
    expect(infos()).toContain('[AddonsManager] access words loaded: addon=ledger count=1');
    expect(warns()).toContain('[AddonsManager] access words refused: addon=phr key=page-read why=not one of this add-on\'s own names (phr-...)');
  });

  test('a name that belongs to another add-on with a longer slug is its owner\'s, not the shorter slug\'s', async () => {
    const manager = await load();
    const words = await manager.accessWordsFor(ANN);
    expect(words.get('phr-x-record')).toBe('a record of x');
    expect(warns()).toContain('[AddonsManager] access words refused: addon=phr key=phr-x-record why=the name belongs to the add-on phr-x');
  });

  test('an add-on that failed to load contributes none', async () => {
    const manager = await load();
    expect((await manager.getStatus()).find((s: any) => s.name === 'broken')).toMatchObject({ loaded: false });
    expect((await manager.accessWordsFor(ANN)).has('broken-thing')).toBe(false);
    expect(infos().some((l) => l.includes('addon=broken'))).toBe(false);
  });

  test('an add-on the site has not enabled, or that is not installed, contributes none', async () => {
    const manager = await load();
    const words = await manager.accessWordsFor(ANN);
    expect(words.has('dormant-note')).toBe(false);
    expect(words.has('ghost-note')).toBe(false);
  });

  test('a per-person add-on\'s words are offered only to a viewer who turned it on', async () => {
    const manager = await load();
    expect((await manager.accessWordsFor(ANN)).get('solo-note')).toBe('saw a note');
    expect((await manager.accessWordsFor({ username: 'bob', roles: ['reader'], isAuthenticated: true })).has('solo-note')).toBe(false);
    expect((await manager.accessWordsFor({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false })).has('solo-note')).toBe(false);
  });
});
