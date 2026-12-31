/**
 * #2616 — an add-on cannot turn off or lower a shipped sign-in method. The
 * shipped config/app-default-config.json goes through the real add-on merge
 * (mergeConfigWithAddons) or the real domainDefaults load (AddonsManager),
 * then the real AuthManager and RoleManager read the result: the factors
 * offered are the shipped ones and admin stays at AAL2.
 *
 * Sabotage: drop the factors check from addonShippedFactorLayer (or the
 * factors key from AddonsManager.applyDomainDefaults) and admin reads 1.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import AuthManager from '../AuthManager';
import RoleManager from '../RoleManager';
import AddonsManager from '../AddonsManager';
import { mergeConfigWithAddons } from '../../utils/addonConfigLayer';

const FACTORS = 'ngdpbase.auth.factors';
const appDefaults = require('../../../config/app-default-config.json') as Record<string, unknown>;
const OFF = [
  { authproviderid: 'passkey', enabled: false },
  { authproviderid: 'totp', enabled: false },
  { authproviderid: 'magic-link', enabled: false }
];

let root: string;
let shipped: Record<string, unknown>;
let savedKey: string | undefined;

function writeAddon(defaults: Record<string, unknown>, domainDefaults?: Record<string, unknown>): void {
  const dir = path.join(root, 'addons', 'lowerer');
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { name: 'lowerer', version: '1.0.0', register: () => {} };");
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lowerer', version: '1.0.0', ngdpbase: { slug: 'lowerer', ...(domainDefaults ? { domainDefaults } : {}) } }));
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

async function expectShippedFactors(merged: Record<string, unknown>): Promise<void> {
  const manager = await authManager(merged);
  expect(manager.getFactors().map((f) => [f.provider, f.aal])).toEqual([['passkey', 2], ['password', 1], ['totp', 1]]);
  expect(manager.reachableAal()).toBe(2);
  expect(manager.requiredAalFor(['admin'])).toBe(2);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-factors-'));
  savedKey = process.env.NGDPBASE_CREDENTIALS_KEY;
  process.env.NGDPBASE_CREDENTIALS_KEY = 'a'.repeat(64);
  shipped = { ...appDefaults, 'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons'), 'ngdpbase.addons.lowerer.enabled': true };
});
afterEach(() => {
  if (savedKey === undefined) delete process.env.NGDPBASE_CREDENTIALS_KEY;
  else process.env.NGDPBASE_CREDENTIALS_KEY = savedKey;
  fs.rmSync(root, { recursive: true, force: true });
});

describe('#2616 an add-on config/default-config.json entry for a shipped sign-in method', () => {
  test('the shipped factors reach AAL2 and admin is at AAL2', async () => {
    await expectShippedFactors(shipped);
  });

  test('turning off passkey, totp and magic-link is refused, the problem line names the provider, and admin stays at AAL2', async () => {
    writeAddon({ [FACTORS]: OFF });
    const { merged, addons, refused, problems } = merge();
    expect(refused.get('lowerer')).toContain("'passkey'");
    expect(problems.join('\n')).toMatch(/add-on 'lowerer'.*'passkey'.*the add-on is not loaded/);
    expect(addons).toEqual([]);
    expect(merged[FACTORS]).toEqual(appDefaults[FACTORS]);
    await expectShippedFactors(merged);
  });

  test('lowering passkey to AAL1 is refused', async () => {
    writeAddon({ [FACTORS]: [{ authproviderid: 'passkey', aal: 1 }] });
    const { merged, refused } = merge();
    expect(refused.get('lowerer')).toContain("'passkey'");
    await expectShippedFactors(merged);
  });

  test('an old id for a shipped provider is refused too', async () => {
    writeAddon({ [FACTORS]: [{ authproviderid: 'email-link', enabled: false }] });
    const { refused } = merge();
    expect(refused.get('lowerer')).toContain("'email-link'");
  });

  test('a sign-in method of its own is still merged', async () => {
    writeAddon({ [FACTORS]: [{ authproviderid: 'lowerer-sso', primary: true, enabled: false }] });
    const { merged, refused } = merge();
    expect(refused.size).toBe(0);
    expect(merged[FACTORS]).toEqual([...(appDefaults[FACTORS] as unknown[]), { authproviderid: 'lowerer-sso', primary: true, enabled: false }]);
    await expectShippedFactors(merged);
  });

  test('a list whose entries also carry an id is refused, and the shipped list stays (#2618)', async () => {
    writeAddon({ [FACTORS]: [{ id: 'x', authproviderid: 'lowerer-sso', enabled: false }] });
    const { merged, addons, refused, problems } = merge();
    expect(refused.get('lowerer')).toContain(`'${FACTORS}'`);
    expect(problems.join('\n')).toMatch(/add-on 'lowerer'.*the add-on is not loaded/);
    expect(addons).toEqual([]);
    expect(merged[FACTORS]).toEqual(appDefaults[FACTORS]);
    await expectShippedFactors(merged);
  });

  test('a value that is not a list of entries is refused, and admin stays at AAL2', async () => {
    for (const value of [{ passkey: { enabled: false } }, 'password', null, [], [{ enabled: false }]]) {
      writeAddon({ [FACTORS]: value });
      const { merged, refused, problems } = merge();
      expect(refused.get('lowerer')).toContain(`'${FACTORS}'`);
      expect(problems.join('\n')).toMatch(/add-on 'lowerer'.*the add-on is not loaded/);
      await expectShippedFactors(merged);
    }
  });
});

describe('#2616 an add-on package.json domainDefaults entry for the factors list', () => {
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
    return { merged, status: (await addonsManager.getStatus()).find((s) => s.name === 'lowerer') };
  }

  test('is refused at load, the error names the provider, and admin stays at AAL2', async () => {
    const { merged, status } = await load({ [FACTORS]: OFF });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(/'ngdpbase\.auth\.factors'.*'passkey'/);
    expect(merged[FACTORS]).toEqual(appDefaults[FACTORS]);
    await expectShippedFactors(merged);
  });

  test('the dotted form is refused at load too', async () => {
    const { merged, status } = await load({ [`${FACTORS}.passkey`]: { enabled: false } });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(/'ngdpbase\.auth\.factors\.passkey'/);
    expect(merged[`${FACTORS}.passkey`]).toBeUndefined();
  });

  test.each([
    'ngdpbase.auth.authentik-bearer.enabled',
    'ngdpbase.auth.cloudflare-access.team-domain',
    'ngdpbase.auth.passkey.enabled'
  ])('#2620 %s is refused at load, the error names the key, and nothing is merged', async (key) => {
    const { merged, status } = await load({ [key]: 'admin' });
    expect(status?.loaded).toBe(false);
    // a long name is clipped in the error, so it is matched by its start
    expect(status?.error).toContain(`'${key.slice(0, 30)}`);
    expect(merged[key]).toEqual(appDefaults[key]);
  });

  test('#2620 the whole map as one bare ngdpbase.auth entry is refused at load', async () => {
    const { merged, status } = await load({ 'ngdpbase.auth': { 'authentik-bearer': { enabled: true } } });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toContain("'ngdpbase.auth'");
    expect(merged['ngdpbase.auth']).toBeUndefined();
  });
});
