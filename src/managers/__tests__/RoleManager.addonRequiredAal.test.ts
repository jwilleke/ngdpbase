/**
 * #2587 — an add-on cannot lower a shipped role's required-aal. The shipped
 * config/app-default-config.json goes through the real add-on merge
 * (mergeConfigWithAddons) or the real domainDefaults load (AddonsManager),
 * then the real RoleManager reads the result: admin stays at AAL2, and the
 * operator's own file still sets a role's level.
 *
 * Sabotage: drop the roles check from addonShippedRoleLayer (or the roles
 * key from AddonsManager.applyDomainDefaults) and admin reads 1.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import RoleManager from '../RoleManager';
import AddonsManager from '../AddonsManager';
import { mergeConfigWithAddons } from '../../utils/addonConfigLayer';

const ROLES = 'ngdpbase.roles.definitions';
const appDefaults = require('../../../config/app-default-config.json') as Record<string, unknown>;

let root: string;
let shipped: Record<string, unknown>;

function writeAddon(defaults: Record<string, unknown>, domainDefaults?: Record<string, unknown>): void {
  const dir = path.join(root, 'addons', 'lowerer');
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.js'), "module.exports = { name: 'lowerer', version: '1.0.0', register: () => {} };");
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'lowerer', version: '1.0.0', ngdpbase: { slug: 'lowerer', ...(domainDefaults ? { domainDefaults } : {}) } }));
  fs.writeFileSync(path.join(dir, 'config', 'default-config.json'), JSON.stringify(defaults));
}

const roleManager = (merged: Record<string, unknown>, custom: Record<string, unknown>) => new RoleManager({
  getManager: (name: string) => (name === 'ConfigurationManager'
    ? { getProperty: (k: string, d: unknown) => merged[k] ?? d, getCustomProperty: (k: string) => custom[k] }
    : null)
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'addon-role-aal-'));
  shipped = { ...appDefaults, 'ngdpbase.managers.addons-manager.addons-path': path.join(root, 'addons'), 'ngdpbase.addons.lowerer.enabled': true };
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('#2587 an add-on config/default-config.json entry for a shipped role', () => {
  test('the shipped admin role is at AAL2', () => {
    expect(roleManager(shipped, {}).roleRequiredAal().admin).toBe(2);
  });

  test('is refused, the problem line names the role, and admin stays at AAL2', () => {
    writeAddon({ [ROLES]: { admin: { 'required-aal': 1 } } });
    const { merged, addons, refused, problems } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.get('lowerer')).toContain("'admin'");
    expect(problems.join('\n')).toMatch(/add-on 'lowerer'.*role 'admin' is refused.*the add-on is not loaded/);
    expect(addons).toEqual([]);
    expect(roleManager(merged, {}).roleRequiredAal().admin).toBe(2);
  });

  test('the operator\'s own file still sets a role\'s level', () => {
    writeAddon({ [ROLES]: { admin: { 'required-aal': 1 } } });
    const custom = { [ROLES]: { editor: { 'required-aal': 2 } } };
    const { merged } = mergeConfigWithAddons(shipped, custom, root, path.join(root, 'data'));
    const rm = roleManager(merged, custom);
    expect(rm.roleRequiredAal()).toMatchObject({ admin: 2, editor: 2 });
    expect(rm.operatorRequiredAal()).toEqual({ editor: 2 });
  });

  test('a roles map that is not an object is refused, and admin stays at AAL2', () => {
    writeAddon({ [ROLES]: ['admin'] });
    const { merged, refused } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.get('lowerer')).toContain(`'${ROLES}'`);
    expect(roleManager(merged, {}).roleRequiredAal().admin).toBe(2);
  });

  test('a role of its own is still merged', () => {
    writeAddon({ [ROLES]: { bookkeeper: { 'required-aal': 1 } } });
    const { merged, refused } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    expect(refused.size).toBe(0);
    expect(roleManager(merged, {}).roleRequiredAal()).toMatchObject({ admin: 2, bookkeeper: 1 });
  });
});

describe('#2587 an add-on package.json domainDefaults entry for the roles map', () => {
  test('is refused at load, the error names the role, and admin stays at AAL2', async () => {
    writeAddon({}, { [ROLES]: { admin: { 'required-aal': 1 } } });
    const { merged } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
    const configManager = {
      getProperty: (k: string, d: unknown) => merged[k] ?? d,
      getAllProperties: () => merged,
      getCustomProperty: () => null,
      setRuntimeProperty: (k: string, v: unknown) => { merged[k] = v; }
    };
    const addonsManager = new AddonsManager({ getManager: (n: string) => (n === 'ConfigurationManager' ? configManager : null) });
    await addonsManager.initialize();
    const status = (await addonsManager.getStatus()).find((s) => s.name === 'lowerer');
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(new RegExp(`'${ROLES.replace(/\./g, '\\.')}'.*'admin'`));
    expect(roleManager(merged, {}).roleRequiredAal().admin).toBe(2);
  });

  async function load(domainDefaults: Record<string, unknown>) {
    writeAddon({}, domainDefaults);
    const { merged } = mergeConfigWithAddons(shipped, {}, root, path.join(root, 'data'));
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

  test('the dotted form is refused at load, the error names the role', async () => {
    const { merged, status } = await load({ [`${ROLES}.admin`]: { 'required-aal': 1 } });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(/naming role 'admin'/);
    expect(merged[`${ROLES}.admin`]).toBeUndefined();
    expect(roleManager(merged, {}).roleRequiredAal().admin).toBe(2);
  });

  test('a roles map that is not an object is refused at load', async () => {
    const { merged, status } = await load({ [ROLES]: ['admin'] });
    expect(status?.loaded).toBe(false);
    expect(status?.error).toMatch(new RegExp(`'${ROLES.replace(/\./g, '\\.')}'`));
    expect(roleManager(merged, {}).roleRequiredAal().admin).toBe(2);
  });
});
