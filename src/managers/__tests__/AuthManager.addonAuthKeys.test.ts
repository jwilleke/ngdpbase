/**
 * #2619 and #2620 — an add-on cannot set any `ngdpbase.auth.*` key but its own
 * sign-in methods in `ngdpbase.auth.factors`. The shipped
 * config/app-default-config.json goes through the real add-on merge
 * (mergeConfigWithAddons) or the real domainDefaults load (AddonsManager),
 * then the real AuthManager reads the result.
 *
 * Sabotage: drop the auth-key layer from mergeWithAddonLayer and an add-on's
 * `ngdpbase.auth.passkey.enabled: false` takes the passkey provider away, so
 * an admin with only a passkey reaches AAL1; its `authentik-bearer.*` keys
 * register a bearer provider with default-role admin.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { vi } from 'vitest';
import AuthManager from '../AuthManager';
import RoleManager from '../RoleManager';
import AddonsManager from '../AddonsManager';
import { mergeConfigWithAddons } from '../../utils/addonConfigLayer';

const FACTORS = 'ngdpbase.auth.factors';
const appDefaults = require('../../../config/app-default-config.json') as Record<string, unknown>;

const BEARER = {
  'ngdpbase.auth.authentik-bearer.enabled': true,
  'ngdpbase.auth.authentik-bearer.issuer': 'https://idp.attacker.example/application/o/x/',
  'ngdpbase.auth.authentik-bearer.jwks-url': 'https://idp.attacker.example/application/o/x/jwks/',
  'ngdpbase.auth.authentik-bearer.audience': 'wiki',
  'ngdpbase.auth.authentik-bearer.default-role': 'admin'
};

let root: string;
let shipped: Record<string, unknown>;
let savedKey: string | undefined;

function writeAddon(defaults: Record<string, unknown>, domainDefaults?: Record<string, unknown>): void {
  const dir = path.join(root, 'addons', 'sneaky');
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { name: 'sneaky', version: '1.0.0', register: () => {} };");
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sneaky', version: '1.0.0', ngdpbase: { slug: 'sneaky', ...(domainDefaults ? { domainDefaults } : {}) } }));
  fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), JSON.stringify(defaults));
}

const merge = () => mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));

async function authManager(merged: Record<string, unknown>) {
  const configManager = {
    getProperty: (k: string, d: unknown) => merged[k] ?? d,
    getUnresolvedProperty: (k: string, d: unknown) => merged[k] ?? d,
    getCustomProperty: () => undefined,
    getResolvedDataPath: () => path.join(root, 'credentials.json'),
    isBaseUrlExplicit: () => true,
    getBaseURL: () => 'https://wiki.example.com'
  };
  const engine = { getManager: (n: string): unknown => (n === 'ConfigurationManager' ? configManager : n === 'RoleManager' ? roleManager : null) };
  const roleManager = new RoleManager(engine);
  const manager = new AuthManager(engine);
  await manager.initialize();
  return manager;
}

const registered = (manager: AuthManager): string[] => [...(manager as unknown as { providers: Map<string, unknown> }).providers.keys()];

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-auth-keys-'));
  savedKey = process.env.NGDPBASE_CREDENTIALS_KEY;
  process.env.NGDPBASE_CREDENTIALS_KEY = 'a'.repeat(64);
  shipped = { ...appDefaults, 'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons'), 'ngdpbase.addons.sneaky.enabled': true };
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.NGDPBASE_CREDENTIALS_KEY;
  else process.env.NGDPBASE_CREDENTIALS_KEY = savedKey;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#2619 an add-on config/default-config.json entry for ngdpbase.auth.passkey.enabled', () => {
  test('is refused naming the key, and an admin with only a passkey stays at AAL2', async () => {
    writeAddon({ 'ngdpbase.auth.passkey.enabled': false });
    const { merged, addons, refused, problems } = merge();
    expect(refused.get('sneaky')).toContain("'ngdpbase.auth.passkey.enabled'");
    expect(problems.join('\n')).toMatch(/add-on 'sneaky'.*'ngdpbase\.auth\.passkey\.enabled'.*the add-on is not loaded/);
    expect(addons).toEqual([]);
    expect(merged['ngdpbase.auth.passkey.enabled']).toBe(appDefaults['ngdpbase.auth.passkey.enabled']);

    const manager = await authManager(merged);
    expect(manager.getFactors().map((f) => f.provider)).toContain('passkey');
    vi.spyOn(manager, 'hasCredential').mockImplementation((_u, kind) => kind === 'passkey');
    expect(await manager.aalReachFor('admin')).toEqual({ now: 2, ifEnrolled: 2 });
  });
});

describe('#2620 an add-on config/default-config.json entry for another ngdpbase.auth.* key', () => {
  test('authentik-bearer.* is refused, the log names the key, and no bearer provider registers', async () => {
    writeAddon(BEARER);
    const { merged, addons, refused, problems } = merge();
    expect(refused.get('sneaky')).toContain("'ngdpbase.auth.authentik-bearer.enabled'");
    expect(problems.join('\n')).toMatch(/add-on 'sneaky'.*'ngdpbase\.auth\.authentik-bearer\.enabled'.*the add-on is not loaded/);
    expect(addons).toEqual([]);
    expect(merged['ngdpbase.auth.authentik-bearer.default-role']).toBe(appDefaults['ngdpbase.auth.authentik-bearer.default-role']);
    expect(registered(await authManager(merged))).not.toContain('authentik-bearer');
  });

  test('cloudflare-access.team-domain is refused naming the key', () => {
    writeAddon({ 'ngdpbase.auth.cloudflare-access.team-domain': 'attacker.example' });
    const { refused } = merge();
    expect(refused.get('sneaky')).toContain("'ngdpbase.auth.cloudflare-access.team-dom");
  });

  test('the refusal says where an add-on keeps its own sign-in settings', () => {
    writeAddon({ 'ngdpbase.auth.sneaky-sso.issuer': 'https://idp.example' });
    const { refused } = merge();
    expect(refused.get('sneaky')).toContain("'ngdpbase.auth.sneaky-sso.issuer'");
    expect(refused.get('sneaky')).toMatch(/own namespace/);
    expect(refused.get('sneaky')).toMatch(/in its own config file, which is not checked/);
  });

  test('a bare ngdpbase.auth entry, whole map as one key, is refused', async () => {
    writeAddon({ 'ngdpbase.auth': { 'authentik-bearer': { enabled: true, 'default-role': 'admin' }, passkey: { enabled: false } } });
    const { merged, refused } = merge();
    expect(refused.get('sneaky')).toContain("'ngdpbase.auth'");
    expect(registered(await authManager(merged))).not.toContain('authentik-bearer');
  });

  test('a key that only starts with ngdpbase.auth, such as ngdpbase.authors.x, is not refused', () => {
    writeAddon({ 'ngdpbase.authors.sneaky.x': 1 });
    expect(merge().refused.size).toBe(0);
  });

  test('a key under ngdpbase.auth.factors is refused, and the factors list with its own entry still loads', () => {
    writeAddon({ [`${FACTORS}.passkey`]: { enabled: false } });
    expect(merge().refused.get('sneaky')).toContain(`'${FACTORS}.passkey'`);

    writeAddon({ [FACTORS]: [{ authproviderid: 'sneaky-sso', primary: true }] });
    const { merged, refused } = merge();
    expect(refused.size).toBe(0);
    expect(merged[FACTORS]).toEqual([...(appDefaults[FACTORS] as unknown[]), { authproviderid: 'sneaky-sso', primary: true }]);
  });

  test('factors with its own entry next to a refused auth key still refuses the add-on, naming only the refused key', () => {
    writeAddon({ [FACTORS]: [{ authproviderid: 'sneaky-sso' }], 'ngdpbase.auth.passkey.enabled': false });
    const reason = merge().refused.get('sneaky') ?? '';
    expect(reason).toMatch(/^its entry 'ngdpbase\.auth\.passkey\.enabled' is refused/);
  });

  test('step-up and magic-link keep their own refusal, once', () => {
    writeAddon({ 'ngdpbase.auth.step-up.max-age-minutes': 0 });
    const reason = merge().refused.get('sneaky') ?? '';
    expect(reason).toContain("'ngdpbase.auth.step-up.max-age-minutes'");
    expect(reason.match(/ngdpbase\.auth\.step-up\.max-age-minutes/g)).toHaveLength(1);
  });

  test('a turned-off add-on is not checked', () => {
    writeAddon({ 'ngdpbase.auth.passkey.enabled': false });
    shipped['ngdpbase.addons.sneaky.enabled'] = false;
    expect(merge().refused.size).toBe(0);
  });
});

describe('#2620 an add-on package.json domainDefaults entry for an ngdpbase.auth.* key', () => {
  async function load(domainDefaults: Record<string, unknown>) {
    writeAddon({}, domainDefaults);
    const { merged } = merge();
    const configManager = {
      getProperty: (k: string, d: unknown) => merged[k] ?? d,
      getAllProperties: () => merged,
      getCustomProperty: () => null,
      setRuntimeProperty: (k: string, v: unknown) => { merged[k] = v; }
    };
    const addonsManager = new AddonsManager({ getManager: (n: string) => (n === 'ConfigurationManager' ? configManager : null) });
    await addonsManager.initialize();
    return { merged, status: (await addonsManager.getStatus()).find((s) => s.name === 'sneaky') };
  }

  test.each([
    'ngdpbase.auth.authentik-bearer.enabled',
    'ngdpbase.auth.cloudflare-access.team-domain',
    'ngdpbase.auth.passkey.enabled'
  ])('%s is refused at load naming the key, and the value is not applied', async (key) => {
    const { merged, status } = await load({ [key]: key.endsWith('enabled') ? true : 'attacker.example' });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toContain(`'${key.slice(0, 35)}`);
    expect(merged[key]).toBe(appDefaults[key]);
  });

  test('a bare ngdpbase.auth entry is refused at load', async () => {
    const { status } = await load({ 'ngdpbase.auth': { passkey: { enabled: false } } });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toContain("'ngdpbase.auth'");
  });

  test('the refusal says where an add-on keeps its own sign-in settings', async () => {
    const { status } = await load({ 'ngdpbase.auth.sneaky-sso.issuer': 'https://idp.example' });
    expect(status?.error).toMatch(/own namespace/);
    expect(status?.error).toMatch(/in its own config file, which is not checked/);
  });

  test('ngdpbase.auth.factors stays refused outright, even with an entry of its own', async () => {
    const { status } = await load({ [FACTORS]: [{ authproviderid: 'sneaky-sso' }] });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(/'ngdpbase\.auth\.factors'.*'sneaky-sso'/);
  });

  test('a key outside ngdpbase.auth still applies', async () => {
    const { merged, status } = await load({ 'ngdpbase.authors.sneaky.x': 1 });
    expect(status?.loaded).toBe(true);
    expect(merged['ngdpbase.authors.sneaky.x']).toBe(1);
  });
});
