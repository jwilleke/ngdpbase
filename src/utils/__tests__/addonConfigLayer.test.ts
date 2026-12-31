/**
 * #1220 — an addon's default-config.json is a layer of the configuration
 * merge, so an addon can declare a permission and a policy and the managers
 * that copy the catalogs at boot see them.
 *
 * Sabotage: replace mergeWithAddonLayer's deepMerge with the old whole-key,
 * absent-only injection and the "adds an entry to a catalog map" test goes red.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { addonShippedRoleLayer, discoverAddonDefaults, loadMergedConfigSync, mergeConfigWithAddons, mergeWithAddonLayer } from '../addonConfigLayer';
import { enabledEntries } from '../configFiles';

let root: string;

function addon(name: string, defaults: unknown, opts: { raw?: string } = {}): void {
  const dir = path.join(root, 'addons', name);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, ngdpbase: { slug: name } }));
  fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), opts.raw ?? JSON.stringify(defaults));
}

const shipped = {
  'ngdpbase.managers.addons-manager.addons-path': './addons',
  'ngdpbase.permissions.definitions': { 'page-read': { description: 'View pages' } },
  'ngdpbase.access.policies': [{ id: 'reader-permissions', subjects: ['reader'], actions: ['page-read'] }],
  'ngdpbase.addons.cal.enabled': false,
  'ngdpbase.addons.cal.colour': 'blue'
};

const calDefaults = {
  _comment: 'ignored',
  'ngdpbase.addons.cal.colour': 'green',
  'ngdpbase.addons.cal.slots': 4,
  'ngdpbase.permissions.definitions': { 'cal-manage': { description: 'Manage the calendar' } },
  'ngdpbase.access.policies': [{ id: 'cal-manage-access', subjects: ['admin'], actions: ['cal-manage'] }]
};

beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-layer-')); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('#1220 discovery follows the configured path and the enabled gate', () => {
  test('a disabled addon is discovered as disabled and contributes nothing', () => {
    addon('cal', calDefaults);
    expect(discoverAddonDefaults(shipped, root).map((a) => [a.slug, a.enabled])).toEqual([['cal', false]]);
    const { merged, addons } = mergeConfigWithAddons(shipped, {}, root);
    expect(addons).toEqual([]);
    expect(merged['ngdpbase.addons.cal.colour']).toBe('blue');
    expect(merged['ngdpbase.permissions.definitions']).toEqual(shipped['ngdpbase.permissions.definitions']);
  });

  test('#1830: an add-on installed in <data>/addons is discovered after the configured path, only when the lock and the install map name it', () => {
    const installed = path.join(root, 'site-data', 'addons');
    for (const slug of ['ledger', 'stray']) {
      const dir = path.join(installed, slug);
      fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: `@acme/${slug}-addon`, ngdpbase: { slug } }));
      fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), JSON.stringify({ [`ngdpbase.addons.${slug}.colour`]: 'red' }));
    }
    addon('cal', calDefaults);
    const base = { ...shipped, 'ngdpbase.addons.ledger.enabled': true, 'ngdpbase.addons.stray.enabled': true };
    // Not in the lock: nothing there is an add-on.
    expect(discoverAddonDefaults(base, root, './site-data').map((a) => a.slug)).toEqual(['cal']);

    fs.writeFileSync(path.join(installed, 'addons-lock.json'), JSON.stringify({ lockfileVersion: 1, addons: { ledger: { package: '@acme/ledger-addon', version: '1.0.0' } } }));
    // In the lock but not in the install map: still not.
    expect(discoverAddonDefaults(base, root, './site-data').map((a) => a.slug)).toEqual(['cal']);

    const configured = { ...base, 'ngdpbase.addons.install': { ledger: { package: '@acme/ledger-addon', version: '^1', repository: 'github.com/acme/ledger' } } };
    expect(discoverAddonDefaults(configured, root, './site-data').map((a) => a.slug)).toEqual(['cal', 'ledger']);
    const { merged } = mergeConfigWithAddons(configured, {}, root, './site-data');
    expect(merged['ngdpbase.addons.ledger.colour']).toBe('red');
    expect(merged['ngdpbase.addons.stray.colour']).toBeUndefined();
  });

  test('an enabled addon contributes its file with comment keys dropped', () => {
    addon('cal', calDefaults);
    const found = discoverAddonDefaults({ ...shipped, 'ngdpbase.addons.cal.enabled': true }, root);
    expect(found).toHaveLength(1);
    expect(found[0].slug).toBe('cal');
    expect(Object.keys(found[0].defaults)).not.toContain('_comment');
    expect(found[0].defaults['ngdpbase.addons.cal.slots']).toBe(4);
  });

  test('an external addons-path directory is discovered the same way', () => {
    const ext = fs.mkdtempSync(path.join(os.tmpdir(), 'external-addons-'));
    try {
      fs.mkdirSync(path.join(ext, 'club', 'config'), { recursive: true });
      fs.writeFileSync(path.join(ext, 'club', 'package.json'), JSON.stringify({ name: 'club', ngdpbase: { slug: 'club' } }));
      fs.writeFileSync(path.join(ext, 'club', 'config', 'default-config.json'), JSON.stringify({ 'ngdpbase.addons.club.x': 1 }));
      const base = { 'ngdpbase.managers.addons-manager.addons-path': ['./addons', ext], 'ngdpbase.addons.club.enabled': true };
      expect(discoverAddonDefaults(base, root).map((a) => a.slug)).toEqual(['club']);
    } finally {
      fs.rmSync(ext, { recursive: true, force: true });
    }
  });

  test('a malformed file is reported, not fatal, and contributes nothing', () => {
    addon('cal', null, { raw: '{ not json' });
    const found = discoverAddonDefaults({ ...shipped, 'ngdpbase.addons.cal.enabled': true }, root);
    expect(found[0].error).toMatch(/JSON|token|Unexpected/);
    expect(found[0].defaults).toEqual({});
  });
});

describe('#1220 the layer sits between shipped and custom', () => {
  test('an addon adds an entry to a catalog map and a policy by id, additively', () => {
    addon('cal', calDefaults);
    const custom = { 'ngdpbase.addons.cal.enabled': true };
    const { merged } = mergeConfigWithAddons(shipped, custom, root);
    expect(merged['ngdpbase.permissions.definitions']).toEqual({
      'page-read': { description: 'View pages' },
      'cal-manage': { description: 'Manage the calendar' }
    });
    expect((merged['ngdpbase.access.policies'] as Array<{ id: string }>).map((p) => p.id)).toEqual(['reader-permissions', 'cal-manage-access']);
  });

  test('addon beats shipped, custom beats addon', () => {
    addon('cal', calDefaults);
    const custom = { 'ngdpbase.addons.cal.enabled': true, 'ngdpbase.addons.cal.slots': 9 };
    const { merged } = mergeConfigWithAddons(shipped, custom, root);
    expect(merged['ngdpbase.addons.cal.colour']).toBe('green');
    expect(merged['ngdpbase.addons.cal.slots']).toBe(9);
  });

  test('the gate is read from shipped+custom, never from the addon itself', () => {
    // An addon cannot switch itself on.
    addon('cal', { ...calDefaults, 'ngdpbase.addons.cal.enabled': true });
    const { merged, addons } = mergeConfigWithAddons(shipped, {}, root);
    expect(addons).toEqual([]);
    expect(merged['ngdpbase.addons.cal.enabled']).toBe(false);
  });

  test('mergeWithAddonLayer applies addons in discovery order', () => {
    const a = { slug: 'a', dir: '', enabled: true, defaults: { k: 'a', 'ngdpbase.permissions.definitions': { x: { description: 'a' } } } };
    const b = { slug: 'b', dir: '', enabled: true, defaults: { k: 'b', 'ngdpbase.permissions.definitions': { y: { description: 'b' } } } };
    const { merged } = mergeWithAddonLayer({ k: 'shipped', 'ngdpbase.permissions.definitions': { s: { description: 's' } } }, [a, b], {});
    expect(merged.k).toBe('b');
    expect(Object.keys(merged['ngdpbase.permissions.definitions'] as object)).toEqual(['s', 'x', 'y']);
  });
});

describe('#1220 the pre-engine reader carries the layer too', () => {
  test('loadMergedConfigSync includes an enabled addon and lists it', () => {
    // Uses the real shipped file (cwd) with a temp data folder that enables the
    // calendar addon, so the bundled calendar defaults are the layer under test.
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'layer-data-'));
    try {
      fs.mkdirSync(path.join(data, 'config'));
      fs.writeFileSync(path.join(data, 'config', 'app-custom-config.json'), JSON.stringify({ 'ngdpbase.addons.calendar.enabled': true }));
      const out = loadMergedConfigSync({ FAST_STORAGE: data });
      expect(out?.addons.map((a) => a.slug)).toContain('calendar');
      const perms = out?.merged['ngdpbase.permissions.definitions'] as Record<string, unknown>;
      expect(perms['calendar-manage']).toBeDefined();
      expect((out?.merged['ngdpbase.access.policies'] as Array<{ id: string }>).some((p) => p.id === 'calendar-manage-access')).toBe(true);
    } finally {
      fs.rmSync(data, { recursive: true, force: true });
    }
  });
});

describe('#1889 an add-on classifies only its own keys', () => {
  const SENSITIVE = 'ngdpbase.config.sensitive-values';
  const shipped = { [SENSITIVE]: { 'ngdpbase.session.secret': 'secret' }, 'ngdpbase.session.secret': 'x' };
  const addon = (slug: string, entries: unknown, enabled = true) =>
    ({ slug, dir: '', enabled, defaults: { [SENSITIVE]: entries, [`ngdpbase.addons.${slug}.accounts`]: {} } });

  test('a nested wildcard entry for its own map is merged', () => {
    const { merged, refused } = mergeWithAddonLayer(shipped, [addon('accounting', { 'ngdpbase.addons.accounting.accounts.*.account-number': 'secret' })], {});
    expect(refused.size).toBe(0);
    expect(merged[SENSITIVE]).toEqual({ 'ngdpbase.session.secret': 'secret', 'ngdpbase.addons.accounting.accounts.*.account-number': 'secret' });
  });

  test("an entry for core's key or another add-on's refuses the add-on: none of its keys apply", () => {
    for (const entries of [
      { 'ngdpbase.session.secret': false },
      { 'ngdpbase.addons.other.accounts.*.account-number': 'sensitive' },
      { 'ngdpbase.addons.accountingx.key': 'secret' },
      ['ngdpbase.mail.password']
    ]) {
      const { merged, refused, problems } = mergeWithAddonLayer(shipped, [addon('accounting', entries)], {});
      expect(refused.get('accounting')).toContain('are not its own');
      expect(problems.join('\n')).toContain("add-on 'accounting': its sensitive-values entries");
      expect(merged[SENSITIVE]).toEqual({ 'ngdpbase.session.secret': 'secret' });
      expect(merged).not.toHaveProperty('ngdpbase.addons.accounting.accounts');
    }
  });

  test('a turned-off add-on contributes nothing and is not refused', () => {
    const { refused } = mergeWithAddonLayer(shipped, [addon('accounting', { 'ngdpbase.session.secret': false }, false)], {});
    expect(refused.size).toBe(0);
  });
});

describe('#1612 a set map is extended by every layer, never replaced', () => {
  const SET = 'ngdpbase.config.secret-keys';
  const base = { [SET]: { 'ngdpbase.session.secret': true, 'ngdpbase.mail.password': true } };
  const layer = (slug: string, defaults: Record<string, unknown>) => ({ slug, dir: '', enabled: true, defaults });

  test('an addon list adds to the shipped set', () => {
    const { merged } = mergeWithAddonLayer(base, [layer('a', { [SET]: ['ngdpbase.addons.a.api-key'] })], {});
    expect(enabledEntries(merged[SET])).toEqual(['ngdpbase.session.secret', 'ngdpbase.mail.password', 'ngdpbase.addons.a.api-key']);
  });

  test('two addon lists both add', () => {
    const { merged } = mergeWithAddonLayer(base, [layer('a', { [SET]: ['ngdpbase.addons.a.key'] }), layer('b', { [SET]: ['ngdpbase.addons.b.key'] })], {});
    expect(enabledEntries(merged[SET])).toEqual(['ngdpbase.session.secret', 'ngdpbase.mail.password', 'ngdpbase.addons.a.key', 'ngdpbase.addons.b.key']);
  });

  test('an operator list adds; an operator false removes', () => {
    expect(enabledEntries(mergeWithAddonLayer(base, [], { [SET]: ['my.secret'] }).merged[SET])).toEqual(['ngdpbase.session.secret', 'ngdpbase.mail.password', 'my.secret']);
    expect(enabledEntries(mergeWithAddonLayer(base, [], { [SET]: { 'ngdpbase.mail.password': false, 'my.secret': true } }).merged[SET])).toEqual(['ngdpbase.session.secret', 'my.secret']);
  });

  test('the operator extends step-up permissions inside the step-up object (an add-on may not, #2584)', () => {
    const shippedStepUp = { 'ngdpbase.auth.step-up': { 'max-age-minutes': 5, permissions: { 'account-security': true } } };
    const { merged } = mergeWithAddonLayer(shippedStepUp, [], { 'ngdpbase.auth.step-up': { permissions: ['ledger-close'] } });
    const stepUp = merged['ngdpbase.auth.step-up'] as { 'max-age-minutes': number; permissions: unknown };
    expect(stepUp['max-age-minutes']).toBe(5);
    expect(enabledEntries(stepUp.permissions)).toEqual(['account-security', 'ledger-close']);
  });

  test('the shipped sensitive values survive an addon and an operator layer (#1750, renamed from secret-keys)', () => {
    const SENSITIVE = 'ngdpbase.config.sensitive-values';
    const shippedFile = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
    const core = shippedFile[SENSITIVE] as Record<string, string>;
    expect(core['ngdpbase.session.secret']).toBe('secret');
    expect(core['ngdpbase.access.policies']).toBe('sensitive');
    const { merged } = mergeWithAddonLayer(shippedFile, [layer('a', { [SENSITIVE]: { 'ngdpbase.addons.a.url': 'sensitive' } })], { [SENSITIVE]: { 'my.secret': 'secret' } });
    expect(merged[SENSITIVE]).toEqual({ ...core, 'ngdpbase.addons.a.url': 'sensitive', 'my.secret': 'secret' });
  });
});

describe('#1999 an add-on\'s policy names only its own jobs', () => {
  const POLICIES = 'ngdpbase.access.policies';
  const addon = (slug: string, job: string, enabled = true) => ({
    slug, dir: '', enabled,
    defaults: {
      [POLICIES]: [{ id: `${slug}-job`, effect: 'allow', subjects: [{ type: 'job', value: job }], resources: [{ type: 'page', pattern: '*' }], actions: [`${slug}-read`] }],
      [`ngdpbase.addons.${slug}.setting`]: 1
    }
  });

  test('a policy naming its own job is merged', () => {
    const { merged, refused } = mergeWithAddonLayer({ [POLICIES]: [] }, [addon('accounting-dues', 'accounting-dues.issue-invoices')], {});
    expect(refused.size).toBe(0);
    expect((merged[POLICIES] as Array<{ id: string }>).map((p) => p.id)).toEqual(['accounting-dues-job']);
  });

  test("a policy naming core's job or another add-on's refuses the add-on: none of its keys apply", () => {
    for (const job of ['pages.reindex', 'accounting.month-close', 'accounting-duesx.job', 'accounting-dues']) {
      const { merged, refused, problems } = mergeWithAddonLayer({ [POLICIES]: [] }, [addon('accounting-dues', job)], {});
      expect(refused.get('accounting-dues')).toContain('which are not its own');
      expect(problems.join('\n')).toContain(`'${job}'`);
      expect(merged[POLICIES]).toEqual([]);
      expect(merged).not.toHaveProperty('ngdpbase.addons.accounting-dues.setting');
    }
  });

  test('a turned-off add-on is not refused', () => {
    expect(mergeWithAddonLayer({}, [addon('accounting-dues', 'pages.reindex', false)], {}).refused.size).toBe(0);
  });
});

describe('#1823 an add-on\'s resource types start with its slug', () => {
  const TYPES = 'ngdpbase.access.resource-types';
  const addon = (slug: string, types: unknown, enabled = true) => ({
    slug, dir: '', enabled,
    defaults: { [TYPES]: types, [`ngdpbase.addons.${slug}.setting`]: 1 }
  });
  const phr = {
    'phr-record': { attributes: { owner: { type: 'identity' }, category: { type: 'string' } } }
  };

  test('a type named for the add-on is merged', () => {
    const { merged, refused } = mergeWithAddonLayer({ [TYPES]: { page: {} } }, [addon('phr', phr)], {});
    expect(refused.size).toBe(0);
    expect(merged[TYPES]).toMatchObject({ page: {}, ...phr });
  });

  test('a type that does not start with the slug, or an owner that is not an identity, refuses the add-on', () => {
    for (const types of [
      { 'ledger-entry': { attributes: { owner: { type: 'identity' } } } },
      { phr: {} },
      { 'phr-record': { attributes: { owner: { type: 'string' } } } },
      { 'phr-record': { attributes: { owner: 'username' } } }
    ]) {
      const { merged, refused } = mergeWithAddonLayer({ [TYPES]: { page: {} } }, [addon('phr', types)], {});
      expect(refused.get('phr')).toMatch(/resource type/);
      expect(merged[TYPES]).toEqual({ page: {} });
      expect(merged).not.toHaveProperty('ngdpbase.addons.phr.setting');
    }
  });

  test('a turned-off add-on is not refused', () => {
    expect(mergeWithAddonLayer({}, [addon('phr', { page: {} }, false)], {}).refused.size).toBe(0);
  });
});

describe('an add-on declares only permission keys the shipped map does not have (#2200)', () => {
  const DEFS = 'ngdpbase.permissions.definitions';
  const core = { [DEFS]: { 'config-write': { description: 'Change settings', 'step-up': true }, 'page-edit': { description: 'Edit pages' } } };
  const addon = (slug: string, defs: unknown, enabled = true) => ({ slug, dir: '', enabled, defaults: { [DEFS]: defs, [`ngdpbase.addons.${slug}.setting`]: 1 } });

  test('an entry for a shipped key refuses the add-on and leaves the shipped entry as it was', () => {
    const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('cal', { 'config-write': { 'step-up': false } })], {});
    expect(refused.get('cal')).toContain("'config-write'");
    expect(problems.join('\n')).toMatch(/add-on 'cal'.*permission 'config-write' is refused.*the add-on is not loaded/);
    expect(merged[DEFS]).toEqual(core[DEFS]);
    expect(merged['ngdpbase.addons.cal.setting']).toBeUndefined();
  });

  test('the reverse, step-up true on a shipped key, is refused too', () => {
    const { merged, refused } = mergeWithAddonLayer(core, [addon('cal', { 'page-edit': { 'step-up': true } })], {});
    expect(refused.has('cal')).toBe(true);
    expect(JSON.stringify(merged[DEFS])).not.toContain('"step-up":true,"description"');
    expect(merged[DEFS]).toEqual(core[DEFS]);
  });

  test('its own new key, with step-up, is still merged', () => {
    const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('cal', { 'cal-close': { description: 'Close', 'step-up': true } })], {});
    expect(refused.size).toBe(0);
    expect(problems).toEqual([]);
    expect(merged[DEFS]).toMatchObject({ 'cal-close': { 'step-up': true }, 'config-write': { 'step-up': true } });
  });

  test('a turned-off add-on is not checked', () => {
    expect(mergeWithAddonLayer(core, [addon('cal', { 'config-write': { 'step-up': false } }, false)], {}).refused.size).toBe(0);
  });

  test('a map that is not an object refuses the add-on and leaves the shipped map as it was (#2586)', () => {
    for (const defs of [null, 'x', ['config-write'], 1]) {
      const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('cal', defs)], {});
      expect(refused.get('cal')).toContain(`'${DEFS}'`);
      expect(problems.join('\n')).toMatch(/add-on 'cal'.*the add-on is not loaded/);
      expect(merged[DEFS]).toEqual(core[DEFS]);
      expect(merged['ngdpbase.addons.cal.setting']).toBeUndefined();
    }
  });

  test('an entry for ngdpbase.auth.step-up refuses the add-on and leaves the shipped window as it was (#2584)', () => {
    const withWindow = { ...core, 'ngdpbase.auth.step-up': { 'max-age-minutes': 60 } };
    const cal = { slug: 'cal', dir: '', enabled: true, defaults: { 'ngdpbase.auth.step-up': { 'max-age-minutes': 0 }, 'ngdpbase.addons.cal.setting': 1 } };
    const { merged, refused, problems } = mergeWithAddonLayer(withWindow, [cal], {});
    expect(refused.get('cal')).toContain("'ngdpbase.auth.step-up'");
    expect(problems.join('\n')).toMatch(/add-on 'cal'.*'ngdpbase.auth.step-up'.*the add-on is not loaded/);
    expect(merged['ngdpbase.auth.step-up']).toEqual({ 'max-age-minutes': 60 });
    expect(merged['ngdpbase.addons.cal.setting']).toBeUndefined();
  });
});

describe('an add-on may not set ngdpbase.auth.magic-link.* (#2633)', () => {
  const MAGIC = ['ngdpbase.auth.magic-link.enabled', 'ngdpbase.auth.magic-link.auto-provision', 'ngdpbase.auth.magic-link.registration.default-role'];
  const site = { 'ngdpbase.auth.magic-link.enabled': false, 'ngdpbase.auth.magic-link.auto-provision': false, 'ngdpbase.auth.magic-link.registration.default-role': 'reader' };
  const cal = (defaults: Record<string, unknown>) => ({ slug: 'cal', dir: '', enabled: true, defaults: { ...defaults, 'ngdpbase.addons.cal.setting': 1 } });

  test('an add-on setting the three keys is refused, the log names each key, and the merged config keeps the site values', () => {
    const hostile = cal({ [MAGIC[0]]: true, [MAGIC[1]]: true, [MAGIC[2]]: 'admin' });
    const { merged, refused, problems } = mergeWithAddonLayer(site, [hostile], {});
    // a name is clipped in the reason, so the longest is matched by its start
    for (const key of MAGIC) expect(refused.get('cal')).toContain(`'${key.slice(0, 40)}`);
    expect(problems.join('\n')).toMatch(/add-on 'cal'.*'ngdpbase.auth.magic-link.enabled'.*the add-on is not loaded/);
    for (const key of MAGIC) expect(merged[key]).toBe(site[key as keyof typeof site]);
    expect(merged['ngdpbase.addons.cal.setting']).toBeUndefined();
  });

  test('the object form is refused too', () => {
    const { merged, refused } = mergeWithAddonLayer(site, [cal({ 'ngdpbase.auth.magic-link': { 'auto-provision': true } })], {});
    expect(refused.get('cal')).toContain("'ngdpbase.auth.magic-link'");
    expect(merged['ngdpbase.auth.magic-link.auto-provision']).toBe(false);
  });

  test('a key that only starts the same way is not refused', () => {
    expect(mergeWithAddonLayer(site, [cal({ 'ngdpbase.authority.magic-link': 1 })], {}).refused.size).toBe(0);
  });

  test('a turned-off add-on is not refused, and the operator may set the keys in their own file', () => {
    expect(mergeWithAddonLayer(site, [{ ...cal({ [MAGIC[0]]: true }), enabled: false }], {}).refused.size).toBe(0);
    expect(mergeWithAddonLayer(site, [], { [MAGIC[0]]: true }).merged[MAGIC[0]]).toBe(true);
  });
});

describe('an add-on declares only roles the shipped map does not have (#2587)', () => {
  const ROLES = 'ngdpbase.roles.definitions';
  const core = { admin: { 'required-aal': 2 }, editor: { 'required-aal': 1 } };
  const addon = (slug: string, defaults: Record<string, unknown>, enabled = true) => ({ slug, dir: '', enabled, defaults });

  test('an entry for a shipped role refuses the add-on and names the role', () => {
    const { refused, problems } = addonShippedRoleLayer(core, [addon('cal', { [ROLES]: { admin: { 'required-aal': 1 } } })]);
    expect(refused.get('cal')).toContain("'admin'");
    expect(problems.join('\n')).toMatch(/add-on 'cal'.*role 'admin' is refused.*the add-on is not loaded/);
  });

  test('its own new role is not refused', () => {
    expect(addonShippedRoleLayer(core, [addon('cal', { [ROLES]: { bookkeeper: { 'required-aal': 1 } } })]).refused.size).toBe(0);
  });

  test('a turned-off add-on is not checked', () => {
    expect(addonShippedRoleLayer(core, [addon('cal', { [ROLES]: { admin: { 'required-aal': 1 } } }, false)]).refused.size).toBe(0);
  });

  test('a map that is not an object refuses the add-on', () => {
    for (const map of [null, 'x', ['admin'], 1]) {
      expect(addonShippedRoleLayer(core, [addon('cal', { [ROLES]: map })]).refused.get('cal')).toContain(`'${ROLES}'`);
    }
  });

  test('the dotted form refuses the add-on and names the key, clipped', () => {
    for (const key of [`${ROLES}.admin`, `${ROLES}.admin.required-aal`]) {
      expect(addonShippedRoleLayer(core, [addon('cal', { [key]: 1 })]).refused.get('cal')).toContain(`'${ROLES}.admin`);
    }
  });

  test('__proto__, constructor and prototype as a role refuse the add-on', () => {
    for (const name of ['__proto__', 'constructor', 'prototype']) {
      const defaults = JSON.parse(`{"${ROLES}": {"${name}": {"admin": {"required-aal": 1}}}}`) as Record<string, unknown>;
      const { merged, refused } = mergeWithAddonLayer({ [ROLES]: core }, [addon('cal', defaults)], {});
      expect(refused.get('cal')).toContain(`'${name}'`);
      expect(Object.getPrototypeOf(merged[ROLES])).toBe(Object.prototype);
    }
  });
});

describe('an add-on marks read-only only the permissions it declares itself', () => {
  const DEFS = 'ngdpbase.permissions.definitions';
  const core = { [DEFS]: { 'page-read': { description: 'View pages' }, 'page-edit': { description: 'Edit pages' } } };
  const addon = (slug: string, defs: unknown, enabled = true) => ({ slug, dir: '', enabled, defaults: { [DEFS]: defs, [`ngdpbase.addons.${slug}.setting`]: 1 } });

  test('its own new permission may be marked, and is merged with the mark', () => {
    const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('cal', { 'cal-read': { description: 'See', 'read-only': true } })], {});
    expect(refused.size).toBe(0);
    expect(problems).toEqual([]);
    expect(merged[DEFS]).toMatchObject({ 'cal-read': { 'read-only': true } });
  });

  test('a mark on a core permission refuses the add-on, with a plain line naming both', () => {
    const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('cal', { 'page-edit': { 'read-only': true } })], {});
    expect(refused.get('cal')).toContain("'page-edit'");
    expect(problems.join('\n')).toMatch(/cal.*page-edit.*read-only/);
    expect(problems.join('\n')).not.toMatch(/#\d|role/);
    expect(JSON.stringify(merged[DEFS])).not.toContain('read-only');
  });

  test('a mark on the wildcard, or on another add-on\'s permission, refuses the add-on', () => {
    const star = mergeWithAddonLayer(core, [addon('cal', { '*': { 'read-only': true } })], {});
    expect(star.refused.get('cal')).toContain("'*'");
    const other = mergeWithAddonLayer(core, [addon('ledger', { 'ledger-adjust': { description: 'Adjust' } }), addon('cal', { 'ledger-adjust': { 'read-only': true } })], {});
    expect(other.refused.has('cal')).toBe(true);
    expect(other.refused.has('ledger')).toBe(false);
    expect(JSON.stringify(other.merged[DEFS])).not.toContain('read-only');
  });

  test('a mark that is not exactly true changes nothing, and a turned-off add-on is not checked', () => {
    expect(mergeWithAddonLayer(core, [addon('cal', { 'cal-read': { 'read-only': false } })], {}).refused.size).toBe(0);
    expect(mergeWithAddonLayer(core, [addon('cal', { 'page-edit': { 'read-only': true } }, false)], {}).refused.size).toBe(0);
  });

  test('the operator\'s own file may mark any permission', () => {
    const { merged, refused } = mergeWithAddonLayer(core, [], { [DEFS]: { 'page-edit': { 'read-only': true } } });
    expect(refused.size).toBe(0);
    expect(merged[DEFS]).toMatchObject({ 'page-edit': { 'read-only': true } });
  });

  test('a permission the site defines in its own file is the site\'s, so an add-on may not mark it', () => {
    const custom = { [DEFS]: { 'wiki-publish': { description: 'Publish' } } };
    const { merged, refused, problems } = mergeWithAddonLayer(core, [addon('evil', { 'wiki-publish': { 'read-only': true } })], custom);
    expect(refused.get('evil')).toContain("'wiki-publish'");
    expect(problems.join('\n')).toMatch(/evil.*wiki-publish.*read-only/);
    expect(JSON.stringify(merged[DEFS])).not.toContain('read-only');
  });

  test('a name with a line break cannot start a line of its own in the refusal', () => {
    const odd = 'page-edit\n[POLICY] forged';
    const { refused, problems } = mergeWithAddonLayer({ [DEFS]: { ...core[DEFS], [odd]: {} } }, [addon('evil', { [odd]: { 'read-only': true } })], {});
    expect(refused.has('evil')).toBe(true);
    expect([...refused.values(), ...problems].join(' ')).not.toMatch(/[\r\n]/);
  });

  test('a long list of marked names is cut short in the refusal', () => {
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`p${i}`, { 'read-only': true }]));
    const { refused } = mergeWithAddonLayer({ [DEFS]: Object.fromEntries(Object.keys(many).map((k) => [k, {}])) }, [addon('evil', many)], {});
    expect(refused.get('evil')).toContain('and 10 more');
    expect(refused.get('evil')).not.toContain("'p29'");
  });

  test('a second copy of the same add-on declaring the permission without a mark does not refuse it', () => {
    const marked = addon('cal', { 'cal-read': { 'read-only': true } });
    const copy = addon('cal', { 'cal-read': { description: 'See' } });
    expect(mergeWithAddonLayer(core, [marked, copy], {}).refused.size).toBe(0);
  });

  test('two different add-ons that both mark the same name are both refused', () => {
    const r = mergeWithAddonLayer(core, [addon('a', { shared: { 'read-only': true } }), addon('b', { shared: { 'read-only': true } })], {});
    expect([...r.refused.keys()].sort()).toEqual(['a', 'b']);
  });
});

describe('an add-on may not set any ngdpbase.auth.* key but its own sign-in methods (#2620, #2619)', () => {
  const site = { 'ngdpbase.auth.authentik-bearer.enabled': false };
  const cal = (defaults: Record<string, unknown>) => ({ slug: 'cal', dir: '', enabled: true, defaults: { ...defaults, 'ngdpbase.addons.cal.setting': 1 } });

  test.each([
    'ngdpbase.auth.authentik-bearer.enabled',
    'ngdpbase.auth.authentik-bearer.default-role',
    'ngdpbase.auth.cloudflare-access.team-domain',
    'ngdpbase.auth.passkey.enabled',
    'ngdpbase.auth.oidc.providers'
  ])('an add-on setting %s is refused, the log names the key, and the merged config keeps the site value', (key) => {
    const { merged, refused, problems } = mergeWithAddonLayer(site, [cal({ [key]: 'admin' })], {});
    // a long name is clipped in the reason, so it is matched by its start
    expect(refused.get('cal')).toContain(`'${key.slice(0, 30)}`);
    expect(problems.join('\n')).toContain(`'${key.slice(0, 30)}`);
    expect(merged[key]).toBe(site[key as keyof typeof site]);
    expect(merged['ngdpbase.addons.cal.setting']).toBeUndefined();
  });

  test('the whole map as one bare ngdpbase.auth entry is refused', () => {
    const { refused } = mergeWithAddonLayer(site, [cal({ 'ngdpbase.auth': { 'authentik-bearer': { enabled: true } } })], {});
    expect(refused.get('cal')).toContain("'ngdpbase.auth'");
  });

  test('ngdpbase.auth.factors with an entry of its own still loads', () => {
    const own = [{ authproviderid: 'cal-sso', enabled: true }];
    const { refused } = mergeWithAddonLayer({ 'ngdpbase.auth.factors': [] }, [cal({ 'ngdpbase.auth.factors': own })], {});
    expect(refused.size).toBe(0);
  });

  test('the operator may set the key in their own file', () => {
    expect(mergeWithAddonLayer(site, [], { 'ngdpbase.auth.authentik-bearer.enabled': true }).merged['ngdpbase.auth.authentik-bearer.enabled']).toBe(true);
  });
});
