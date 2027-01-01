/**
 * #1964 — page audience `addon:<slug>`: people who turned on the per-person
 * add-on <slug>.
 *
 * One rule, in Tier 1, so the page view, the page list and search agree. Run
 * against the SHIPPED policies with a real PolicyEvaluator,
 * PolicyDecisionPoint, PolicyInformationPoint, PageManager and SearchManager,
 * and a real AddonsManager loading add-on folders from a mkdtemp directory.
 * Only the page store, the search index and the account store are fakes.
 *
 * An audience covers every action, and an administrator (`admin-system`) is
 * its one exception (operator, 2026-10-23). `access:` is not read (#2255).
 *
 * Sabotage: drop the enabled add-ons from Tier 1 and the "phr on" rows go red;
 * match `addon:<slug>` against roles and the spoof row goes red; resolve the
 * add-ons per page and the once-per-batch rows go red.
 */
vi.unmock('../../managers/SearchManager');
vi.unmock('../../managers/PageManager');

import fs from 'fs';
import os from 'os';
import path from 'path';
import fse from 'fs-extra';
import SearchManager from '../../managers/SearchManager';
import PageManager from '../../managers/PageManager';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyInformationPoint from '../PolicyInformationPoint';
import { PageAudienceRefusedError } from '../../managers/PageManager';
import logger from '../../utils/logger';
import { CORE_PAGE_PROVIDER_KEY } from '../../context/corePageProviderKey';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')
) as Record<string, unknown>;

type Meta = Record<string, unknown>;
const page = (title: string, extra: Meta = {}): Meta => ({ title, uuid: `u-${title}`, 'system-category': 'general', ...extra });

/** Title → frontmatter. */
const PAGES: Record<string, Meta> = {
  'Open Page': page('Open Page'),
  'Health Notes': page('Health Notes', { audience: ['addon:phr'] }),
  'Health Or Admin': page('Health Or Admin', { audience: ['addon:phr', 'admin'] }),
  // `ledger` is enabled on the site but not per-person.
  'Ledger Notes': page('Ledger Notes', { audience: ['addon:ledger'] }),
  // No add-on of that name.
  'Ghost Notes': page('Ghost Notes', { audience: ['addon:nosuch'] }),
  // Per-person, but the site has not enabled it, so it is not loaded.
  'Dormant Notes': page('Dormant Notes', { audience: ['addon:dormant'] })
};

/** Add-ons on disk: slug → manifest. */
const ADDONS: Record<string, Meta> = { phr: { perPerson: true }, ledger: {}, dormant: { perPerson: true } };
const SITE_ENABLED = ['phr', 'ledger'];

const pat = markSubject({ username: 'pat', roles: ['reader'], isAuthenticated: true });     // phr on
const olly = markSubject({ username: 'olly', roles: ['reader'], isAuthenticated: true });   // phr off
const root = markSubject({ username: 'root', roles: ['admin'], isAuthenticated: true });    // admin, phr off
const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });

/** What each subject may open, from the rule. */
const EXPECTED: Array<[string, Record<string, unknown>, string[]]> = [
  ['phr on', pat, ['Health Notes', 'Health Or Admin', 'Open Page']],
  ['phr off', olly, ['Open Page']],
  // #1964 (operator, 2026-10-23): an administrator is the audience's one
  // exception, so every audience page opens for them, add-on or not.
  ['admin, phr off', root, ['Dormant Notes', 'Ghost Notes', 'Health Notes', 'Health Or Admin', 'Ledger Notes', 'Open Page']],
  ['anonymous', anonymous, ['Open Page']]
];

describe('page audience addon:<slug> (#1964)', () => {
  let tmpDir: string;
  let users: Record<string, { username: string; isActive: boolean; preferences: Record<string, unknown> }>;
  /** The stub role store: the roles each account holds. The PIP reads them for every decision. */
  let held: Record<string, string[]>;
  let corpus: Record<string, Meta>;
  let pip: PolicyInformationPoint;
  let pageManager: PageManager;
  let searchManager: SearchManager;
  let addonsManager: { enabledAddonsFor: (ctx: unknown) => Promise<string[]> };
  let enabledFor: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), 'pip-addon-audience-'));
    for (const [slug, manifest] of Object.entries(ADDONS)) {
      const dir = path.join(tmpDir, slug);
      await fse.ensureDir(dir);
      await fse.writeJson(path.join(dir, 'package.json'), { name: slug, version: '1.0.0', ngdpbase: manifest });
      await fse.writeFile(path.join(dir, 'index.js'), `module.exports = { name: '${slug}', version: '1.0.0', register: function () {} };\n`);
    }
    // Every switch is on for pat, including the add-ons that cannot match.
    users = {
      pat: { username: 'pat', isActive: true, preferences: { 'phr.enabled': true, 'ledger.enabled': true, 'dormant.enabled': true, 'nosuch.enabled': true } },
      olly: { username: 'olly', isActive: true, preferences: { 'phr.enabled': false } },
      root: { username: 'root', isActive: true, preferences: {} },
      ed: { username: 'ed', isActive: true, preferences: {} }
    };
    held = { pat: ['reader'], olly: ['reader'], root: ['admin'], ed: ['editor'] };
    corpus = { ...PAGES };

    const config: Record<string, unknown> = {
      ...shipped,
      'ngdpbase.managers.addons-manager.enabled': true,
      'ngdpbase.managers.addons-manager.addons-path': tmpDir,
      'ngdpbase.page.provider.filesystem.storagedir': path.join(tmpDir, 'pages'),
      'ngdpbase.addons': {},
      'ngdpbase.version': '99.0.0'
    };
    for (const slug of SITE_ENABLED) config[`ngdpbase.addons.${slug}.enabled`] = true;
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key in config ? config[key] : def),
        getAddonDeclaredDefaults: () => ({}),
        setProperty: async () => {},
        getAllProperties: () => ({}),
        getResolvedDataPath: () => path.join(tmpDir, 'pages'),
        getCustomProperty: () => null,
        setRuntimeProperty: () => {}
      },
      UserManager: { getUser: async (u: string) => users[u] },
      RoleManager: { resolveUserRoles: async (_ctx: unknown, u: string) => held[u] ?? [] }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;

    const evaluator = new PolicyEvaluator(engine);
    managers.PolicyEvaluator = evaluator;
    managers.PolicyDecisionPoint = new PolicyDecisionPoint(engine);
    await evaluator.initialize();
    pip = new PolicyInformationPoint(engine);
    await pip.initialize();
    managers.PolicyInformationPoint = pip;

    vi.resetModules();
    const { default: AddonsManager } = await import('../../managers/AddonsManager');
    const am = new AddonsManager(engine);
    managers.AddonsManager = am;
    await am.initialize();
    addonsManager = am;
    enabledFor = vi.spyOn(addonsManager, 'enabledAddonsFor');

    pageManager = new PageManager(engine);
    pageManager.__setProviderForTest({
      getPageMetadata: async (name: string) => corpus[name] ?? null,
      getAllPageInfo: async () => Object.entries(corpus).map(([title, metadata]) => ({ title, metadata }))
    });
    managers.PageManager = pageManager;

    searchManager = new SearchManager(engine);
    const hits = () => Object.keys(corpus).map((name, i) => ({ name, title: name, score: 100 - i, snippet: name, metadata: {} }));
    (searchManager as unknown as { provider: unknown }).provider = {
      search: async () => hits(),
      advancedSearch: async () => hits()
    };
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fse.remove(tmpDir).catch(() => {});
  });

  const sorted = (xs: Iterable<string>): string[] => [...xs].sort();

  test('only phr is a per-person add-on that can match (the fixture is as described)', async () => {
    expect(await pip.subjectEnabledAddons(pat)).toEqual(['phr']);
    expect(await pip.subjectEnabledAddons(olly)).toEqual([]);
  });

  test.each(EXPECTED)('%s: the page view opens exactly the expected pages', async (_label, subject, expected) => {
    const opened: string[] = [];
    for (const title of Object.keys(PAGES)) {
      if (await pip.canUserAccessPage(subject, title, 'view')) opened.push(title);
    }
    expect(sorted(opened)).toEqual(expected);
  });

  test.each(EXPECTED)('%s: the door for the request\'s own page agrees', async (_label, subject, expected) => {
    for (const title of Object.keys(PAGES)) {
      const allowed = await pip.checkPagePermissionWithContext(
        { pageName: title, content: '', userContext: subject, pageMetadata: corpus[title] }, 'view');
      expect(allowed, title).toBe(expected.includes(title));
    }
  });

  test.each(EXPECTED)('%s: the page list shows exactly the expected pages', async (_label, subject, expected) => {
    expect(sorted(await pageManager.listPagesFor(subject, 'view'))).toEqual(expected);
  });

  test.each(EXPECTED)('%s: search finds exactly the expected pages', async (_label, subject, expected) => {
    expect(sorted((await searchManager.searchWithContext({ userContext: subject }, 'notes')).map((h) => h.name))).toEqual(expected);
    expect(sorted((await searchManager.advancedSearchWithContext({ userContext: subject }, { query: '' })).map((h) => h.name))).toEqual(expected);
  });

  test('turning the add-on off hides the page again; on shows it', async () => {
    users.pat.preferences['phr.enabled'] = false;
    expect(await pip.canUserAccessPage(pat, 'Health Notes', 'view')).toBe(false);
    expect(await pageManager.listPagesFor(pat)).not.toContain('Health Notes');
    users.olly.preferences['phr.enabled'] = true;
    expect(await pip.canUserAccessPage(olly, 'Health Notes', 'view')).toBe(true);
    expect(await pageManager.listPagesFor(olly)).toContain('Health Notes');
  });

  test('an anonymous subject never matches, even carrying the name of someone with it on', async () => {
    const posing = markSubject({ username: 'pat', roles: ['anonymous'], isAuthenticated: false });
    expect(await pip.canUserAccessPage(posing, 'Health Notes', 'view')).toBe(false);
    expect(await pageManager.listPagesFor(posing)).toEqual(['Open Page']);
  });

  test('a role or username spelled addon:phr does not match the entry', async () => {
    const spoof = markSubject({ username: 'addon:phr', roles: ['reader', 'addon:phr'], isAuthenticated: true });
    expect(await pip.canUserAccessPage(spoof, 'Health Notes', 'view')).toBe(false);
  });

  test('a list or search resolves the subject\'s add-ons once, not once per page', async () => {
    for (let i = 0; i < 20; i++) corpus[`Health ${i}`] = page(`Health ${i}`, { audience: ['addon:phr'] });
    enabledFor.mockClear();
    const listed = await pageManager.listPagesFor(pat);
    expect(listed.filter((t) => /^Health \d+$/.test(t))).toHaveLength(20);
    expect(enabledFor).toHaveBeenCalledTimes(1);
    enabledFor.mockClear();
    await searchManager.searchWithContext({ userContext: pat }, 'notes');
    expect(enabledFor).toHaveBeenCalledTimes(1);
  });

  test('a list with no page naming an add-on never asks for the subject\'s add-ons', async () => {
    corpus = { 'Open Page': PAGES['Open Page'], 'Admins': page('Admins', { audience: ['admin'] }) };
    enabledFor.mockClear();
    await pageManager.listPagesFor(pat);
    await pip.canUserAccessPage(pat, 'Admins', 'view');
    expect(enabledFor).not.toHaveBeenCalled();
  });

  describe('a slug that can match nobody is warned about, naming the page and the slug', () => {
    test('at startup: unknown, not per-person, and not loaded', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const found = await pageManager.reportUnmatchableAddonAudiences();
      expect(found).toEqual([
        { page: 'Ledger Notes', slug: 'ledger' },
        { page: 'Ghost Notes', slug: 'nosuch' },
        { page: 'Dormant Notes', slug: 'dormant' }
      ]);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines.some((l) => l.includes("'Ghost Notes'") && l.includes("'addon:nosuch'"))).toBe(true);
      expect(lines.some((l) => l.includes('phr'))).toBe(false);
    });

    test('a page naming only loaded per-person add-ons is not warned about', () => {
      expect(pageManager.unmatchableAddonAudience({ audience: ['addon:phr', 'admin'] })).toEqual([]);
      // #2255: `access:` is no longer read, so an add-on named there is not warned about.
      expect(pageManager.unmatchableAddonAudience({ access: { view: ['addon:phr'], edit: ['addon:ledger'] } })).toEqual([]);
    });
  });

  test('without AddonsManager an addon entry matches nobody', async () => {
    const bare = new PolicyInformationPoint({
      getManager: (n: string) => (n === 'AddonsManager' ? null : (pip as unknown as { engine: { getManager(n: string): unknown } }).engine.getManager(n))
    });
    await bare.initialize();
    expect(await bare.canUserAccessPage(pat, 'Health Notes', 'view')).toBe(false);
    expect(await bare.canUserAccessPage(root, 'Health Or Admin', 'view')).toBe(true);
  });
  describe('an audience covers every action; admins are the exception (operator, 2026-10-23); access: is not read (#2255)', () => {
    // An editor holds page-edit, page-delete and page-rename by policy, so
    // only the audience can refuse them.
    const ed = markSubject({ username: 'ed', roles: ['editor'], isAuthenticated: true });
    const decide = (subject: unknown, title: string, action: string): Promise<boolean> =>
      pip.checkPagePermissionWithContext({ pageName: title, content: '', userContext: subject, pageMetadata: corpus[title] }, action);

    beforeEach(() => {
      corpus['Treasury'] = page('Treasury', { audience: ['treasurer'] });
      corpus['Editors Only'] = page('Editors Only', { access: { view: ['editor'] } });
    });

    test('the editor holds the actions on an open page (the fixture is as described)', async () => {
      for (const action of ['view', 'edit', 'delete', 'rename']) {
        expect(await decide(ed, 'Open Page', action), action).toBe(true);
      }
    });

    test.each([['Treasury'], ['Health Notes']])('%s: someone outside the audience is refused view, edit, delete and rename', async (title) => {
      for (const action of ['view', 'edit', 'delete', 'rename']) {
        expect(await decide(ed, title, action), action).toBe(false);
        expect(await pip.canUserAccessPage(ed, title, action), action).toBe(false);
      }
    });

    test.each([['Treasury'], ['Health Notes']])('%s: an administrator outside the audience may view, edit, delete and rename', async (title) => {
      for (const action of ['view', 'edit', 'delete', 'rename']) {
        expect(await decide(root, title, action), action).toBe(true);
      }
    });

    test('a member of the audience still meets policy for edit: a reader with phr on may view but not edit', async () => {
      expect(await decide(pat, 'Health Notes', 'view')).toBe(true);
      expect(await decide(pat, 'Health Notes', 'edit')).toBe(false);
    });

    test('access: view is no longer read (#2255): it binds nobody', async () => {
      expect(await decide(root, 'Editors Only', 'view')).toBe(true);
      expect(await decide(ed, 'Editors Only', 'view')).toBe(true);
      expect(await pageManager.listPagesFor(root, 'view')).toContain('Editors Only');
    });

    test('lists and search include audience pages for an administrator, and not for others', async () => {
      expect(await pageManager.listPagesFor(root, 'view')).toEqual(expect.arrayContaining(['Treasury', 'Health Notes']));
      expect(await pageManager.listPagesFor(ed, 'view')).not.toContain('Treasury');
      const found = (await searchManager.searchWithContext({ userContext: root }, 'notes')).map((h) => h.name);
      expect(found).toEqual(expect.arrayContaining(['Treasury', 'Health Notes']));
      const edFound = (await searchManager.searchWithContext({ userContext: ed }, 'notes')).map((h) => h.name);
      expect(edFound).not.toContain('Treasury');
      expect(edFound).not.toContain('Health Notes');
    });

    test('the admin-system question is asked once per list, and only when an audience leaves the subject out', async () => {
      const pdp = (pip as unknown as { engine: { getManager(n: string): { permits: (...a: unknown[]) => unknown } } }).engine.getManager('PolicyDecisionPoint');
      const permits = vi.spyOn(pdp, 'permits');
      await pageManager.listPagesFor(root, 'view');
      expect(permits.mock.calls.filter((c) => c[1] === 'admin-system')).toHaveLength(1);
      permits.mockClear();
      corpus = { 'Open Page': PAGES['Open Page'] };
      await pageManager.listPagesFor(root, 'view');
      expect(permits.mock.calls.filter((c) => c[1] === 'admin-system')).toHaveLength(0);
    });

    describe('PageManager\'s write door asks the same rule', () => {
      let written: string[];
      let deleted: string[];
      beforeEach(() => {
        written = [];
        deleted = [];
        const provider = pageManager.getCurrentPageProvider(CORE_PAGE_PROVIDER_KEY) as unknown as Record<string, unknown>;
        Object.assign(provider, {
          getPage: async (name: string) => (corpus[name] ? { title: name, uuid: corpus[name].uuid, content: 'body', metadata: corpus[name] } : null),
          savePage: async (name: string) => { written.push(name); return { name, uuid: corpus[name]?.uuid ?? 'u-new' }; },
          deletePage: async (name: string) => { deleted.push(name); return true; },
          getRawFile: async (name: string) => ({ filePath: `/pages/${name}.md`, content: 'raw' }),
          pageExists: (name: string) => name in corpus
        });
      });

      test.each([['Treasury'], ['Health Notes']])('%s: save, rename, delete and the raw file are refused to someone outside the audience', async (title) => {
        await expect(pageManager.savePage(title, 'new body', { ...corpus[title] }, ed, { skipValidation: true })).rejects.toBeInstanceOf(PageAudienceRefusedError);
        await expect(pageManager.savePage(`${title} Renamed`, 'body', { ...corpus[title], title: `${title} Renamed` }, ed, { skipValidation: true, moveFrom: title })).rejects.toBeInstanceOf(PageAudienceRefusedError);
        await expect(pageManager.deletePage(title, ed)).rejects.toBeInstanceOf(PageAudienceRefusedError);
        await expect(pageManager.getRawPageContent(title, ed)).rejects.toBeInstanceOf(PageAudienceRefusedError);
        await expect(pageManager.saveRawPageWithAdminOverride(title, `---\ntitle: ${title}\n---\nx`, ed)).rejects.toBeInstanceOf(PageAudienceRefusedError);
        expect(written).toEqual([]);
        expect(deleted).toEqual([]);
      });

      test.each([['Treasury'], ['Health Notes']])('%s: an administrator outside the audience gets through the door', async (title) => {
        await pageManager.savePage(title, 'new body', { ...corpus[title] }, root, { skipValidation: true, skipConflictCheck: true });
        expect(written).toEqual([title]);
        expect(await pageManager.getRawPageContent(title, root)).toEqual({ filePath: `/pages/${title}.md`, content: 'raw' });
        expect(await pageManager.deletePage(title, root)).toBe(true);
        expect(deleted).toEqual([title]);
      });

      test('a member of the audience gets through the door', async () => {
        // An editor, as ed is: the door also asks may they edit at all (#1815), and a reader may not.
        held.pat = ['editor'];
        await pageManager.savePage('Health Notes', 'new body', { ...corpus['Health Notes'] }, markSubject({ ...pat, roles: ['editor'] }), { skipValidation: true, skipConflictCheck: true });
        expect(written).toEqual(['Health Notes']);
      });

      test('a page with no audience is not refused for an audience', async () => {
        // An editor, as ed is: the door also asks may they edit at all (#1815), and a reader may not.
        held.olly = ['editor'];
        await pageManager.savePage('Open Page', 'new body', { ...corpus['Open Page'] }, markSubject({ ...olly, roles: ['editor'] }), { skipValidation: true, skipConflictCheck: true });
        expect(written).toEqual(['Open Page']);
      });
    });
  });
});
