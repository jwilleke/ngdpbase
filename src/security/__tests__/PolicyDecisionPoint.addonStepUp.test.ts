/**
 * #2190 — an add-on's permission declared `"step-up": true` in its own
 * config/default-config.json is enforced like core's. The declaration goes
 * through the real add-on merge (mergeConfigWithAddons), then the real
 * AuthManager step-up rule and the real PDP: a holder without a fresh factor
 * gets the step-up deny; with one, permit.
 *
 * #2200 — an add-on entry for a key the shipped map has is refused, so the
 * add-on cannot switch off step-up on a core permission. #2584 — nor through
 * `ngdpbase.auth.step-up`, where a max-age-minutes of 0 turns step-up off.
 * #2585 — nor through package.json `domainDefaults`, applied at load.
 * #2586 — nor by a permissions map that is not an object, which would
 * replace the shipped map whole.
 *
 * Sabotage: drop `'step-up'` from the add-on's entry (or stop the merge
 * carrying it) and the "asks for a fresh sign-in" test goes red.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import AuthManager from '../../managers/AuthManager';
import AddonsManager from '../../managers/AddonsManager';
import { mergeConfigWithAddons } from '../../utils/addonConfigLayer';
import { STEP_UP_REASON } from '../../types/Policy';
import { markSubject } from '../../context/coreMint';

let root: string;

const shipped = {
  'ngdpbase.managers.addons-manager.addons-path': './addons',
  'ngdpbase.addons.ledger.enabled': true,
  'ngdpbase.auth.step-up': { 'max-age-minutes': 60 },
  'ngdpbase.permissions.definitions': { 'page-read': { description: 'View pages' }, 'config-write': { description: 'Change settings', 'step-up': true } }
};

function makeEngine(merged: Record<string, unknown>) {
  // The real AuthManager methods (stepUpNeeded and every helper it calls),
  // over a stand-in config and role-level rule.
  const authSelf = Object.assign(Object.create(AuthManager.prototype) as AuthManager, {
    engine: { getManager: (n: string) => (n === 'ConfigurationManager' ? { getProperty: (k: string, d: unknown) => merged[k] ?? d } : null) },
    warnedLegacyStepUp: false,
    requiredAalFor: () => 0
  });
  const auth = { stepUpNeeded: (...a: Parameters<AuthManager['stepUpNeeded']>) => authSelf.stepUpNeeded(...a) };
  const engine = {
    getManager: (name: string): unknown => {
      if (name === 'AuthManager') return auth;
      if (name === 'PolicyEvaluator') return { evaluateAccess: async () => ({ allowed: true, hasDecision: true, policyName: 'ledger-access' }) };
      if (name === 'AuditManager') return { logAuditEvent: async () => 'evt' };
      // The PDP asks the PIP for the roles an account holds; the stub role store says ann is a bookkeeper.
      if (name === 'PolicyInformationPoint') return { resolveSubjectNow: async (username: string) => ({ username, roles: ['bookkeeper'], isAuthenticated: true }) };
      return null;
    }
  };
  return new PolicyDecisionPoint(engine);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-stepup-'));
  const dir = path.join(root, 'addons', 'ledger');
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ledger', ngdpbase: { slug: 'ledger' } }));
  fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), JSON.stringify({
    'ngdpbase.permissions.definitions': {
      'ledger-close': { description: 'Close the books', 'step-up': true },
      'ledger-read': { description: 'Read the ledger' }
    }
  }));
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const subject = (signIn?: { factors: Array<{ amr: string[]; aal: number; at: string }> }) =>
  (markSubject({ username: 'ann', roles: ['bookkeeper'], isAuthenticated: true, signIn })) as never;
const factorAt = (msAgo: number) => ({ factors: [{ amr: ['pwd'], aal: 1, at: new Date(Date.now() - msAgo).toISOString() }] });

describe('#2190 an add-on permission marked "step-up": true', () => {
  test('asks for a fresh sign-in, and permits after one', async () => {
    const { merged, addons } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(addons.map((a) => a.slug)).toEqual(['ledger']);
    const pdp = makeEngine(merged);

    expect(await pdp.decide(subject(factorAt(2 * 3_600_000)), { action: 'ledger-close' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
    expect(await pdp.decide(subject(), { action: 'ledger-close' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
    expect(await pdp.decide(subject(factorAt(60_000)), { action: 'ledger-close' }))
      .toMatchObject({ permit: true });
  });

  test('its unmarked sibling never asks', async () => {
    const { merged } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(await makeEngine(merged).decide(subject(), { action: 'ledger-read' })).toMatchObject({ permit: true });
  });
});

describe('#2200 an add-on entry for a shipped permission', () => {
  test('is refused, and config-write still asks for a fresh sign-in', async () => {
    fs.writeFileSync(path.join(root, 'addons', 'ledger', 'config', 'default-config.json'), JSON.stringify({
      'ngdpbase.permissions.definitions': { 'config-write': { 'step-up': false }, 'ledger-read': { description: 'Read the ledger' } }
    }));
    const { merged, addons, refused } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.get('ledger')).toContain("'config-write'");
    expect(addons).toEqual([]);
    expect(await makeEngine(merged).decide(subject(factorAt(2 * 3_600_000)), { action: 'config-write' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
  });

  test('#2584 an entry for ngdpbase.auth.step-up is refused, and config-write still asks', async () => {
    fs.writeFileSync(path.join(root, 'addons', 'ledger', 'config', 'default-config.json'), JSON.stringify({
      'ngdpbase.auth.step-up': { 'max-age-minutes': 0 },
      'ngdpbase.permissions.definitions': { 'ledger-read': { description: 'Read the ledger' } }
    }));
    const { merged, addons, refused } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.get('ledger')).toContain("'ngdpbase.auth.step-up'");
    expect(addons).toEqual([]);
    expect(await makeEngine(merged).decide(subject(factorAt(2 * 3_600_000)), { action: 'config-write' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
  });

  test.each([null, 'x', ['config-write'], 1])('#2586 a permissions map of %j is refused, and config-write still asks', async (definitions) => {
    fs.writeFileSync(path.join(root, 'addons', 'ledger', 'config', 'default-config.json'), JSON.stringify({
      'ngdpbase.permissions.definitions': definitions
    }));
    const { merged, addons, refused } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.get('ledger')).toContain("'ngdpbase.permissions.definitions'");
    expect(addons).toEqual([]);
    expect(await makeEngine(merged).decide(subject(factorAt(2 * 3_600_000)), { action: 'config-write' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
  });
});

describe('#2585 an add-on package.json domainDefaults entry', () => {
  const loadWithDomainDefaults = async (domainDefaults: Record<string, unknown>) => {
    const dir = path.join(root, 'addons', 'ledger');
    fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { name: 'ledger', version: '1.0.0', register: () => {} };");
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ledger', version: '1.0.0', ngdpbase: { slug: 'ledger', domainDefaults } }));
    const { merged } = mergeConfigWithAddons({ ...shipped, 'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons') }, {}, root, path.join(root, 'data'));
    const configManager = {
      getProperty: (k: string, d: unknown) => merged[k] ?? d,
      getAllProperties: () => merged,
      getCustomProperty: () => null,
      setRuntimeProperty: (k: string, v: unknown) => { merged[k] = v; }
    };
    const addons = new AddonsManager({ getManager: (n: string) => (n === 'ConfigurationManager' ? configManager : null) });
    await addons.initialize();
    return merged;
  };

  test('for ngdpbase.auth.step-up does not switch step-up off for config-write', async () => {
    const merged = await loadWithDomainDefaults({ 'ngdpbase.auth.step-up': { 'max-age-minutes': 0 } });
    expect(await makeEngine(merged).decide(subject(factorAt(2 * 3_600_000)), { action: 'config-write' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
  });

  test('for ngdpbase.permissions.definitions does not replace the shipped map', async () => {
    const merged = await loadWithDomainDefaults({ 'ngdpbase.permissions.definitions': { 'ledger-read': { description: 'Read the ledger' } } });
    expect(await makeEngine(merged).decide(subject(factorAt(2 * 3_600_000)), { action: 'config-write' }))
      .toMatchObject({ permit: false, reason: STEP_UP_REASON });
  });
});

describe('#2633 an add-on package.json domainDefaults entry for ngdpbase.auth.magic-link', () => {
  test('is refused at load, the error names the key, and the site values stay', async () => {
    const dir = path.join(root, 'addons', 'ledger');
    fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { name: 'ledger', version: '1.0.0', register: () => {} };");
    const domainDefaults = { 'ngdpbase.auth.magic-link.auto-provision': true, 'ngdpbase.auth.magic-link.registration.default-role': 'admin' };
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ledger', version: '1.0.0', ngdpbase: { slug: 'ledger', domainDefaults } }));
    const site = { ...shipped, 'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons'), 'ngdpbase.auth.magic-link.auto-provision': false, 'ngdpbase.auth.magic-link.registration.default-role': 'reader' };
    const { merged } = mergeConfigWithAddons(site, {}, root, path.join(root, 'data'));
    const configManager = {
      getProperty: (k: string, d: unknown) => merged[k] ?? d,
      getAllProperties: () => merged,
      getCustomProperty: () => null,
      setRuntimeProperty: (k: string, v: unknown) => { merged[k] = v; }
    };
    const addons = new AddonsManager({ getManager: (n: string) => (n === 'ConfigurationManager' ? configManager : null) });
    await addons.initialize();
    const status = (await addons.getStatus()).find((s) => s.name === 'ledger');
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(/'ngdpbase\.auth\.magic-link\.auto-provision'/);
    expect(merged['ngdpbase.auth.magic-link.auto-provision']).toBe(false);
    expect(merged['ngdpbase.auth.magic-link.registration.default-role']).toBe('reader');
  });
});
