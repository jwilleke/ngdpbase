/**
 * #1639 — the admin permissions screen lists every permission entry with its
 * source, audit and step-up settings and the policies that grant it, and plans
 * a change to one entry's settings, refusing what the boot check would refuse.
 */
import { permissionRows, planPermissionChange, grantsByPermission, PERMISSION_DEFINITIONS_KEY } from '../permissionSettings';
import type { PermissionConfigReader } from '../permissionSettings';
import type { Policy } from '../../types/Policy';

const P = PERMISSION_DEFINITIONS_KEY;

const SHIPPED: Record<string, unknown> = {
  'page-read': { description: 'View pages', label: 'View pages', audit: { 'on-failure': 'continue', enabled: false } },
  'page-edit': { description: 'Edit pages', audit: { 'on-failure': 'continue' } },
  'config-manage': { description: 'Change settings', 'step-up': true },
  'pushed-pages-edit': { description: 'Edit pushed pages' }
};

function reader(opts: { custom?: Record<string, unknown>; addon?: Record<string, unknown>; live?: Record<string, unknown>; extra?: Record<string, unknown> } = {}): PermissionConfigReader {
  const declared = { [P]: { ...SHIPPED, ...(opts.addon ?? {}) }, 'ngdpbase.audit.events': {} };
  const custom = opts.custom ?? {};
  const live = opts.live ?? { ...declared, ...custom, [P]: { ...SHIPPED, ...(opts.addon ?? {}), ...((custom[P]) ?? {}) } };
  return {
    getProperty: (key: string, def?: unknown) => (key in live ? live[key] : (opts.extra?.[key] ?? def)),
    getDefaultProperty: (key: string, def?: unknown) => (key === P ? SHIPPED : key === 'ngdpbase.audit.events' ? {} : def),
    getDeclaredProperty: (key: string, def?: unknown) => (key in declared ? (declared as Record<string, unknown>)[key] : def),
    getCustomProperty: (key: string) => custom[key] ?? null
  };
}

const POLICIES: Policy[] = [
  { id: 'admin-full', name: 'Administrators', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read', 'page-edit', 'config-manage'] },
  { id: 'reader', effect: 'allow', subjects: [{ type: 'role', value: 'reader' }], actions: ['page-read'] },
  { id: 'no-edit', effect: 'deny', subjects: [{ type: 'role', value: 'demo' }], actions: ['page-edit'] },
  { id: 'vault', effect: 'allow', subjects: [{ type: 'role', value: 'vault-owner' }], resources: [{ type: 'vault', pattern: '*' }], actions: ['page-edit'] },
  { id: 'signed-in', effect: 'allow', subjects: [{ type: 'authenticated' }], actions: ['page-read'] }
];

describe('#1639 permission rows', () => {
  test('lists every entry with source, audit and step-up', () => {
    const rows = permissionRows(reader({
      addon: { 'journal-write': { description: 'Write journal', audit: { 'on-failure': 'refuse' } } },
      custom: { [P]: { 'site-only-thing': { description: 'Site' }, 'page-read': { audit: { enabled: true } } } }
    }), POLICIES);
    const by = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(rows.map((r) => r.name)).toEqual([...rows.map((r) => r.name)].sort());
    expect(by['page-edit']).toMatchObject({ source: 'shipped', customised: false, auditDeclared: true, auditEnabled: true, onFailure: 'continue', stepUp: false });
    expect(by['page-read']).toMatchObject({ source: 'shipped', customised: true, auditEnabled: true });
    expect(by['config-manage']).toMatchObject({ auditDeclared: false, auditEnabled: false, onFailure: '', stepUp: true });
    expect(by['journal-write']).toMatchObject({ source: 'add-on' });
    expect(by['site-only-thing']).toMatchObject({ source: 'custom' });
  });

  test('shows which roles and policies grant or deny each permission', () => {
    const rows = permissionRows(reader(), POLICIES);
    const edit = rows.find((r) => r.name === 'page-edit')!;
    expect(edit.grants).toEqual([
      { subjectType: 'role', subject: 'admin', policy: 'Administrators', effect: 'allow', limited: false },
      { subjectType: 'role', subject: 'demo', policy: 'no-edit', effect: 'deny', limited: false },
      { subjectType: 'role', subject: 'vault-owner', policy: 'vault', effect: 'allow', limited: true }
    ]);
    const read = rows.find((r) => r.name === 'page-read')!;
    expect(read.grants.map((g) => g.subject)).toEqual(['admin', 'authenticated', 'reader']);
  });

  test('a policy action of * names every permission', () => {
    const grants = grantsByPermission([{ id: 'all', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], actions: ['*'] }], ['page-read']);
    expect(grants['page-read']).toHaveLength(1);
  });

  test('a record is marked not grantable', () => {
    const rows = permissionRows(reader({ addon: { 'system-start': { description: 'Started', grantable: false, audit: { 'on-failure': 'continue' } } } }), []);
    expect(rows.find((r) => r.name === 'system-start')!.grantable).toBe(false);
  });
});

describe('#1639 planning a permission change', () => {
  test('switching audit on writes only that field into the custom layer, keeping other custom entries', () => {
    const plan = planPermissionChange(reader({ custom: { [P]: { 'page-edit': { audit: { 'on-failure': 'refuse' } } } } }), 'page-read', { auditEnabled: true });
    expect(plan).toEqual({ ok: true, changed: true, custom: { 'page-edit': { audit: { 'on-failure': 'refuse' } }, 'page-read': { audit: { enabled: true } } } });
  });

  test('changing the on-failure rule and the step-up flag', () => {
    expect(planPermissionChange(reader(), 'page-edit', { onFailure: 'refuse' })).toMatchObject({ ok: true, custom: { 'page-edit': { audit: { 'on-failure': 'refuse' } } } });
    expect(planPermissionChange(reader(), 'page-edit', { stepUp: true })).toMatchObject({ ok: true, custom: { 'page-edit': { 'step-up': true } } });
    expect(planPermissionChange(reader(), 'config-manage', { stepUp: false })).toMatchObject({ ok: true, custom: { 'config-manage': { 'step-up': false } } });
  });

  test('no change writes nothing', () => {
    expect(planPermissionChange(reader(), 'page-edit', { auditEnabled: true, onFailure: 'continue', stepUp: false })).toEqual({ ok: true, custom: null, changed: false });
  });

  test('an unknown permission is refused', () => {
    expect(planPermissionChange(reader(), 'no-such-thing', { stepUp: true })).toMatchObject({ ok: false });
  });

  test('an on-failure rule outside refuse or continue is refused', () => {
    expect(planPermissionChange(reader(), 'page-edit', { onFailure: 'critical' })).toMatchObject({ ok: false, reason: expect.stringContaining('refuse or continue') });
  });

  test('switching on an event nothing in this build declares is refused, as at boot', () => {
    const custom = { [P]: { 'site-only-thing': { description: 'Site' } } };
    const plan = planPermissionChange(reader({ custom }), 'site-only-thing', { auditEnabled: true });
    expect(plan).toMatchObject({ ok: false, reason: expect.stringContaining('nothing in this build emits it') });
  });

  test('switching on audit for a shipped permission that declares no event is refused', () => {
    const plan = planPermissionChange(reader(), 'pushed-pages-edit', { auditEnabled: true });
    expect(plan).toMatchObject({ ok: false, reason: expect.stringContaining('nothing in this build emits it') });
  });

  test('switching a declared event off is allowed', () => {
    expect(planPermissionChange(reader(), 'page-edit', { auditEnabled: false })).toMatchObject({ ok: true, custom: { 'page-edit': { audit: { enabled: false } } } });
  });

  test('setting an on-failure rule while audit stays off on an undeclared entry keeps it off', () => {
    expect(planPermissionChange(reader(), 'pushed-pages-edit', { onFailure: 'refuse', auditEnabled: false })).toMatchObject({ ok: true, custom: { 'pushed-pages-edit': { audit: { 'on-failure': 'refuse', enabled: false } } } });
  });

  test('an audit edit a pre-#1638 ngdpbase.audit.events entry overrides is refused', () => {
    const r = reader({ live: { [P]: SHIPPED, 'ngdpbase.audit.events': { 'page-edit': { 'on-failure': 'refuse' } } } });
    expect(planPermissionChange(r, 'page-edit', { auditEnabled: false })).toMatchObject({ ok: false, reason: expect.stringContaining('ngdpbase.audit.events') });
    expect(planPermissionChange(r, 'page-edit', { stepUp: true })).toMatchObject({ ok: true });
  });
});
