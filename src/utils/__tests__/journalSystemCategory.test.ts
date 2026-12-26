/**
 * #1507 — the journal's system-category and vault are declared by the journal
 * add-on, in addons/journal/config/default-config.json, not by core config.
 * Core reads the entry live from the add-on whether it is on or off (#1559).
 *
 * Reads the real shipped config and the real bundled add-ons, so moving the
 * entry back into core (or dropping it from the add-on) goes red here.
 */
vi.unmock('../../managers/AddonsManager');
vi.unmock('../../managers/PolicyEvaluator');

import path from 'path';
import ValidationManager from '../../managers/ValidationManager';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import PolicyDecisionPoint from '../../security/PolicyDecisionPoint';
import fs from 'fs-extra';
import os from 'os';
import { mergeConfigWithAddons, mergeWithAddonLayer } from '../addonConfigLayer';
import { clearPendingWords, commitStoreCopy, storeKindFromConfig, type StoreKind } from '../privateStoreDoor';
import { TEST_PRIVATE_STORE_KDF, createUserKeys } from '../privateStoreCrypto';
import { storeMetaPath, systemCategoryVaults } from '../privateStorePath';
import { systemCategoryValueProblems } from '../systemCategoryRules';
import type { WikiEngine } from '../../types/WikiEngine';
import { MaintenanceState } from '../maintenanceState';

const SC = 'ngdpbase.system-category';
const ROOT = process.cwd();
const shipped = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'app-default-config.json'), 'utf8')) as Record<string, unknown>;
const journalDefaults = JSON.parse(fs.readFileSync(path.join(ROOT, 'addons', 'journal', 'config', 'default-config.json'), 'utf8')) as Record<string, unknown>;

/**
 * The entry core shipped before #1507; the move changes none of it but `owner`
 * (and #1503 dropped `source`). #3090 then changed `encrypt` from false to
 * "site": the journal vault follows the site's default vault.
 */
const BEFORE_1507 = {
  label: 'journal',
  description: 'Personal journal entries — schema.org BlogPosting at JSON-LD render time (#791)',
  default: false,
  enabled: true,
  storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/journal/' },
  defaultPrivate: 'choice',
  encrypt: 'site',
  shareMaxDays: 15,
  'page-badge': { color: 'bg-info', label: 'Journal', title: 'Journal entry' }
};

function journalOf(merged: Record<string, unknown>): Record<string, unknown> | undefined {
  return (merged[SC] as Record<string, Record<string, unknown>>).journal;
}

function validationManagerFor(merged: Record<string, unknown>): Promise<ValidationManager> {
  const configManager = { getProperty: (key: string, def: unknown) => merged[key] ?? def };
  const engine = {
    getManager: (name: string) => (name === 'ConfigurationManager' ? configManager : undefined),
    maintenance: new MaintenanceState()
  } as unknown as WikiEngine;
  const vm = new ValidationManager(engine);
  return vm.initialize().then(() => vm);
}

describe('#1507 the journal declares its own system-category', () => {
  test('core config no longer carries it', () => {
    expect((shipped[SC] as Record<string, unknown>).journal).toBeUndefined();
  });

  test('the journal add-on declares it, owner journal, with the values core shipped before', () => {
    const entry = (journalDefaults[SC] as Record<string, unknown>).journal;
    expect(entry).toEqual({ ...BEFORE_1507, owner: 'journal' });
  });
});

describe('#1507 the journal category resolves from the add-on', () => {
  test('turned off: readable, owned by journal, same vault, not offered', async () => {
    const { merged, problems, refused } = mergeConfigWithAddons(shipped, { 'ngdpbase.addons.journal.enabled': false }, ROOT);
    expect(problems).toEqual([]);
    expect(refused.size).toBe(0);
    expect(journalOf(merged)).toEqual({ ...BEFORE_1507, owner: 'journal', enabled: false });

    const vm = await validationManagerFor(merged);
    expect(vm.getCategoryConfig('journal')).toMatchObject({ key: 'journal', owner: 'journal' });
    expect(vm.getVaultId('journal')).toBe('journal');
    expect(vm.getAllSystemCategories().map((c) => c.label)).not.toContain('journal');
    expect(storeKindFromConfig((key, def) => merged[key] ?? def, 'journal')).toEqual({ id: 'journal', owner: 'journal', encrypt: false });
  });

  test('turned on: offered, with the same label, vault and privacy as before', async () => {
    const { merged, problems } = mergeConfigWithAddons(shipped, { 'ngdpbase.addons.journal.enabled': true }, ROOT);
    expect(problems).toEqual([]);
    expect(journalOf(merged)).toEqual({ ...BEFORE_1507, owner: 'journal' });

    const vm = await validationManagerFor(merged);
    expect(vm.getAllSystemCategories().map((c) => c.label)).toContain('journal');
    expect(vm.getVaultId('journal')).toBe('journal');
    expect(vm.getShareMaxDays('journal')).toBe(15);
    expect(vm.getDefaultPrivate('journal', {})).toBe(true);
    expect(vm.getDefaultPrivate('journal', { 'journal.defaultPrivate': false })).toBe(false);
  });

  test('a site override of encrypt or defaultPrivate is ignored, with a warning', () => {
    const custom = {
      'ngdpbase.addons.journal.enabled': true,
      [SC]: { journal: { encrypt: true, defaultPrivate: true, description: 'Our diary' } }
    };
    const { merged, problems } = mergeConfigWithAddons(shipped, custom, ROOT);
    expect(journalOf(merged)).toMatchObject({ encrypt: 'site', defaultPrivate: 'choice', description: 'Our diary', owner: 'journal' });
    expect(problems).toEqual([
      expect.stringMatching(/journal\.encrypt.*owner 'journal'.*ignored/),
      expect.stringMatching(/journal\.defaultPrivate.*owner 'journal'.*ignored/)
    ]);
  });
});

describe('#3090 a site can turn encryption on for the journal vault (#2243)', () => {
  let pagesDir: string;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'journal-site-encrypt-')), 'pages');
  });
  afterEach(async () => {
    clearPendingWords();
    await fs.remove(path.dirname(pagesDir));
  });

  /** The real shipped config and the real journal add-on, with the site's own `general.encrypt`. */
  function mergedWithGeneralEncrypt(encrypt: boolean | undefined): { merged: Record<string, unknown>; problems: string[] } {
    const custom: Record<string, unknown> = { 'ngdpbase.addons.journal.enabled': true };
    if (encrypt !== undefined) custom[SC] = { general: { encrypt } };
    const { merged, problems } = mergeConfigWithAddons(shipped, custom, ROOT);
    return { merged, problems };
  }

  const getOf = (merged: Record<string, unknown>) => (key: string, def: unknown): unknown => merged[key] ?? def;

  test('the site\'s default vault unencrypted: a new journal vault is created unencrypted', async () => {
    const { merged, problems } = mergedWithGeneralEncrypt(false);
    expect(problems).toEqual([]);
    const kind = storeKindFromConfig(getOf(merged), 'journal');
    expect(kind).toEqual({ id: 'journal', owner: 'journal', encrypt: false });
    await commitStoreCopy({ pagesDirectory: pagesDir, username: 'molly', kind: kind as StoreKind });
    expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'journal'))).toMatchObject({ kind: 'journal', encrypt: false });
    expect(await fs.readJson(storeMetaPath(pagesDir, 'molly', 'journal'))).not.toHaveProperty('dekWrap');
  });

  test('the site\'s default vault sealed: a new journal vault is created sealed, with a wrapped key', async () => {
    const { merged, problems } = mergedWithGeneralEncrypt(true);
    expect(problems).toEqual([]);
    const kind = storeKindFromConfig(getOf(merged), 'journal');
    expect(kind).toEqual({ id: 'journal', owner: 'journal', encrypt: true });
    const k = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    await commitStoreCopy({ pagesDirectory: pagesDir, username: 'molly', kind: kind as StoreKind, kek: k.kek, newEnvelope: k.envelope });
    const meta = await fs.readJson(storeMetaPath(pagesDir, 'molly', 'journal'));
    expect(meta).toMatchObject({ kind: 'journal', encrypt: true });
    expect(meta.dekWrap).toBeDefined();
  });

  test('with no setting of the site\'s, as shipped, the journal vault is unencrypted, as the default vault is', () => {
    const { merged } = mergedWithGeneralEncrypt(undefined);
    expect(storeKindFromConfig(getOf(merged), 'journal')?.encrypt).toBe(false);
  });

  test('the journal vault is sealed exactly when the site\'s default vault is, in every reader of the config', () => {
    for (const on of [true, false]) {
      const { merged } = mergedWithGeneralEncrypt(on);
      const vaults = systemCategoryVaults(merged[SC]);
      expect(vaults.find((v) => v.vaultId === 'journal')?.encrypt).toBe(on);
      expect(vaults.find((v) => v.isDefault)?.encrypt).toBe(on);
    }
  });

  test('a site cannot choose per journal: app-custom-config.json setting journal.encrypt warns and is ignored', () => {
    const { merged, problems } = mergeConfigWithAddons(
      shipped,
      { 'ngdpbase.addons.journal.enabled': true, [SC]: { general: { encrypt: true }, journal: { encrypt: false } } },
      ROOT
    );
    expect(journalOf(merged)).toMatchObject({ encrypt: 'site' });
    expect(problems).toEqual([expect.stringMatching(/journal\.encrypt.*owner 'journal'.*ignored/)]);
    expect(storeKindFromConfig(getOf(merged), 'journal')?.encrypt).toBe(true);
  });

  test('an add-on that declares encrypt: true cannot be downgraded by app-custom-config.json', () => {
    const addon = {
      slug: 'healthlog',
      dir: '/nonexistent/healthlog',
      enabled: true,
      defaults: {
        [SC]: {
          healthlog: {
            label: 'healthlog',
            storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/healthlog/' },
            encrypt: true
          }
        }
      }
    };
    const { merged, problems } = mergeWithAddonLayer(
      shipped,
      [addon] as unknown as Parameters<typeof mergeWithAddonLayer>[1],
      { [SC]: { general: { encrypt: false }, healthlog: { encrypt: false } } } as never
    );
    const entry = (merged[SC] as Record<string, Record<string, unknown>>).healthlog;
    expect(entry.encrypt).toBe(true);
    expect(problems).toEqual([expect.stringMatching(/healthlog\.encrypt.*owner 'healthlog'.*ignored/)]);
    expect(storeKindFromConfig(getOf(merged), 'healthlog')?.encrypt).toBe(true);
  });
});

describe('#3090 "site" is a value of a non-default entry\'s encrypt only', () => {
  test('a default: true entry declaring encrypt "site" is flagged: it cannot inherit from itself', () => {
    const problems = systemCategoryValueProblems('general', { default: true, encrypt: 'site' });
    expect(problems).toHaveLength(1);
    expect(problems[0].message).toMatch(/general.*encrypt.*"site".*default/);
  });

  test('a non-default entry may declare encrypt true, false or "site"; any other value is flagged', () => {
    for (const ok of [true, false, 'site']) expect(systemCategoryValueProblems('journal', { encrypt: ok })).toEqual([]);
    for (const bad of ['true', 'yes', 1, null]) expect(systemCategoryValueProblems('journal', { encrypt: bad })).toHaveLength(1);
  });

  test('an add-on whose entry is the default one, or declares encrypt "site" on a default entry, is refused at load', () => {
    const { problems } = mergeWithAddonLayer(
      shipped,
      [{ slug: 'odd', dir: '/nonexistent/odd', enabled: true, defaults: { [SC]: { odd: { label: 'odd', encrypt: 'site', storageLocation: { defaultstore: 'pages/', privatestore: 'pages/vaults/{user}/odd/' }, default: true } } } }] as unknown as Parameters<typeof mergeWithAddonLayer>[1],
      {} as never
    );
    expect(problems.join('\n')).toMatch(/odd.*refused/);
  });

  test('a site\'s own default entry with encrypt "site" is reported at startup, and read as not sealed', async () => {
    const merged = { ...shipped, [SC]: { ...(shipped[SC] as Record<string, unknown>), general: { ...(shipped[SC] as Record<string, Record<string, unknown>>).general, encrypt: 'site' } } };
    expect(systemCategoryVaults(merged[SC]).find((v) => v.isDefault)?.encrypt).toBe(false);
  });
});

describe('#1507 making a journal entry public is the journal add-on\'s policy', () => {
  type Policy = { id: string; resources?: Array<{ type: string; pattern: string }> };

  function evaluatorOver(config: Record<string, unknown>): PolicyEvaluator {
    const configManager = { getProperty: (key: string, def: unknown) => (key in config ? config[key] : def) };
    const managers: Record<string, unknown> = { ConfigurationManager: configManager };
    const engine = { getManager: (n: string) => managers[n] ?? null };
    managers.PolicyDecisionPoint = new PolicyDecisionPoint(engine);
    const pe = new PolicyEvaluator(engine);
    (pe as unknown as { configManager: unknown }).configManager = configManager;
    return pe;
  }

  const roles = [...Object.keys(shipped['ngdpbase.roles.definitions'] as Record<string, unknown>), 'nobody'];
  const categoriesAsked = ['general', 'journal', 'capture', 'system'];

  async function decisions(config: Record<string, unknown>): Promise<Record<string, boolean>> {
    const pe = evaluatorOver(config);
    const out: Record<string, boolean> = {};
    for (const role of roles) {
      for (const category of categoriesAsked) {
        const r = await pe.evaluateAccess({
          pageName: 'Diary', action: 'page-public',
          userContext: { username: 'jim', roles: [role], isAuthenticated: true } as never,
          attributes: { 'system-category': category }
        });
        out[`${role}/${category}`] = r.hasDecision === true && r.allowed === true;
      }
    }
    return out;
  }

  /** The policies as core shipped them before #1507: journal inside page-public-access, no journal-page-public. */
  function before1507(policies: Policy[]): Policy[] {
    return policies
      .filter((p) => p.id !== 'journal-page-public')
      .map((p) => (p.id === 'page-public-access'
        ? { ...p, resources: [...(p.resources ?? []), { type: 'system-category', pattern: 'journal' }] }
        : p));
  }

  test('core\'s page-public-access no longer names journal; the add-on declares journal-page-public', () => {
    const core = (shipped['ngdpbase.access.policies'] as Policy[]).find((p) => p.id === 'page-public-access');
    expect(core?.resources?.map((r) => r.pattern)).toEqual(['general', 'capture']);
    const own = (journalDefaults['ngdpbase.access.policies'] as Policy[]).find((p) => p.id === 'journal-page-public');
    expect(own?.resources).toEqual([{ type: 'system-category', pattern: 'journal' }]);
  });

  test('with the add-on on, every role\'s page-public decision is what it was before', async () => {
    const { merged } = mergeConfigWithAddons(shipped, { 'ngdpbase.addons.journal.enabled': true }, ROOT);
    const now = await decisions(merged);
    const was = await decisions({ ...merged, 'ngdpbase.access.policies': before1507(merged['ngdpbase.access.policies'] as Policy[]) });
    expect(now).toEqual(was);
    expect(now['contributor/journal']).toBe(true);
    expect(now['nobody/journal']).toBe(false);
  });

  test('with the add-on off, nobody may make a journal entry public; general and capture are unchanged', async () => {
    const { merged } = mergeConfigWithAddons(shipped, { 'ngdpbase.addons.journal.enabled': false }, ROOT);
    const now = await decisions(merged);
    for (const role of roles) expect({ role, journal: now[`${role}/journal`] }).toEqual({ role, journal: false });
    expect(now['contributor/general']).toBe(true);
    expect(now['contributor/capture']).toBe(true);
  });
});
