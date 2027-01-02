/**
 * #1640 — the admin policies screen lists the policies in force with their
 * source, and plans a change to the site's own entries of
 * ngdpbase.access.policies, refusing what the validator or the role list refuses.
 */
import { policyRows, policiesForPermission, planPolicyChange, policyFromForm, POLICIES_KEY } from '../policyAdmin';
import type { PolicyConfigReader } from '../policyAdmin';
import PolicyValidator from '../../managers/PolicyValidator';

const SHIPPED = [
  { id: 'admin-full', name: 'Administrators', effect: 'allow', subjects: [{ type: 'role', value: 'admin' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read', 'page-edit'] },
  { id: 'reader', name: 'Readers', effect: 'allow', subjects: [{ type: 'role', value: 'reader' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read'] }
];
const ADDON = [{ id: 'addon-rule', name: 'Add-on', effect: 'allow', subjects: [{ type: 'authenticated' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-read'] }];
const PERMS = { 'page-read': { description: 'Read' }, 'page-edit': { description: 'Edit' } };
const ROLES = { admin: { name: 'admin' }, reader: { name: 'reader' }, editor: { name: 'editor' } };

function reader(custom: unknown[] | null = null): PolicyConfigReader {
  const declared = [...SHIPPED, ...ADDON];
  const live = custom === null ? declared : [...declared.filter((d) => !custom.some((c) => (c as { id: string }).id === d.id)), ...custom];
  return {
    getProperty: (k: string, d?: unknown) => (k === POLICIES_KEY ? live : k === 'ngdpbase.roles.definitions' ? ROLES : k === 'ngdpbase.permissions.definitions' ? PERMS : d),
    getDefaultProperty: (k: string, d?: unknown) => (k === POLICIES_KEY ? SHIPPED : d),
    getDeclaredProperty: (k: string, d?: unknown) => (k === POLICIES_KEY ? declared : d),
    getCustomProperty: (k: string) => (k === POLICIES_KEY ? custom : null)
  };
}

let validator: PolicyValidator;
beforeAll(async () => {
  const cm = { getProperty: (k: string, d: unknown) => reader().getProperty(k, d), getUnresolvedProperty: (_k: string, d: unknown) => d };
  validator = new PolicyValidator({ getManager: (n: string) => (n === 'ConfigurationManager' ? cm : null) });
  await validator.initialize();
});
const plan = (custom: unknown[] | null, change: Parameters<typeof planPolicyChange>[2]) =>
  planPolicyChange(reader(custom), { policyProblems: (l: unknown) => validator.policyProblems(l) }, change);

describe('#1640 policy rows', () => {
  test('source, customised and disabled', () => {
    const rows = policyRows(reader([{ ...SHIPPED[1], enabled: false }, { id: 'mine', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }], actions: ['page-edit'] }]));
    const by = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(by['admin-full']).toMatchObject({ source: 'shipped', customised: false, disabled: false, removable: false });
    expect(by['reader']).toMatchObject({ source: 'shipped', customised: true, disabled: true });
    expect(by['addon-rule']).toMatchObject({ source: 'add-on' });
    expect(by['mine']).toMatchObject({ source: 'custom', removable: true, effect: 'deny' });
    expect(by['mine'].subjects).toEqual(['role:editor']);
  });

  test('who can do X lists policies naming the permission or *, disabled ones marked', () => {
    const c = reader([{ id: 'all', effect: 'deny', subjects: [{ type: 'anyone' }], actions: ['*'], enabled: false }]);
    const ids = policiesForPermission(c, 'page-edit').map((r) => [r.id, r.disabled]);
    expect(ids).toEqual([['admin-full', false], ['all', true]]);
  });
});

describe('#1640 planning a change', () => {
  test('disable a shipped policy stores a copy with enabled false', () => {
    const r = plan(null, { action: 'disable', id: 'reader' });
    expect(r).toEqual({ ok: true, changed: true, custom: [{ ...SHIPPED[1], enabled: false }] });
  });

  test('enable removes the copy when it matches the shipped policy again', () => {
    const r = plan([{ ...SHIPPED[1], enabled: false }], { action: 'enable', id: 'reader' });
    expect(r).toEqual({ ok: true, changed: true, custom: undefined });
  });

  test('enable keeps an edited copy, without the flag', () => {
    const edited = { ...SHIPPED[1], name: 'Changed' };
    const r = plan([{ ...edited, enabled: false }], { action: 'enable', id: 'reader' });
    expect(r).toEqual({ ok: true, changed: true, custom: [edited] });
  });

  test('disabling a disabled policy changes nothing', () => {
    expect(plan([{ ...SHIPPED[1], enabled: false }], { action: 'disable', id: 'reader' })).toMatchObject({ ok: true, changed: false });
  });

  test('add a custom policy', () => {
    const p = { id: 'editors-deny', name: 'Editors denied', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'page', pattern: '*' }], actions: ['page-edit'] };
    expect(plan(null, { action: 'add', policy: p })).toEqual({ ok: true, changed: true, custom: [p] });
  });

  test('add refuses a duplicate id, a bad id, an unknown role and an unknown permission', () => {
    const base = { name: 'X', effect: 'allow', resources: [{ type: 'page', pattern: '*' }], subjects: [{ type: 'role', value: 'editor' }], actions: ['page-read'] };
    expect(plan(null, { action: 'add', policy: { ...base, id: 'reader' } })).toMatchObject({ ok: false, reason: expect.stringContaining('already') });
    expect(plan(null, { action: 'add', policy: { ...base, id: 'Bad Id!' } })).toMatchObject({ ok: false, reason: expect.stringContaining('id') });
    expect(plan(null, { action: 'add', policy: { ...base, id: 'x', subjects: [{ type: 'role', value: 'ghost' }] } })).toMatchObject({ ok: false, reason: expect.stringContaining("'ghost'") });
    expect(plan(null, { action: 'add', policy: { ...base, id: 'x', actions: ['page-fly'] } })).toMatchObject({ ok: false, reason: expect.stringContaining("'page-fly'") });
  });

  test('edit a shipped policy stores a full copy; editing back to the original drops it', () => {
    const edited = { ...SHIPPED[1], actions: ['page-read', 'page-edit'] };
    expect(plan(null, { action: 'edit', policy: edited })).toEqual({ ok: true, changed: true, custom: [edited] });
    expect(plan([edited], { action: 'edit', policy: SHIPPED[1] })).toEqual({ ok: true, changed: true, custom: undefined });
  });

  test('editing keeps a policy disabled', () => {
    const r = plan([{ ...SHIPPED[1], enabled: false }], { action: 'edit', policy: { ...SHIPPED[1], name: 'X' } });
    expect(r).toEqual({ ok: true, changed: true, custom: [{ ...SHIPPED[1], name: 'X', enabled: false }] });
  });

  test('remove is for custom-only policies; a shipped one is refused with the reason', () => {
    const mine = { id: 'mine', name: 'Mine', effect: 'allow', resources: [{ type: 'page', pattern: '*' }], subjects: [{ type: 'authenticated' }], actions: ['page-read'] };
    expect(plan([mine], { action: 'remove', id: 'mine' })).toEqual({ ok: true, changed: true, custom: undefined });
    expect(plan(null, { action: 'remove', id: 'reader' })).toMatchObject({ ok: false, reason: expect.stringContaining('Disable') });
  });

  test('reset drops the site copy of a shipped policy, and refuses where there is none', () => {
    expect(plan([{ ...SHIPPED[1], name: 'X' }], { action: 'reset', id: 'reader' })).toEqual({ ok: true, changed: true, custom: undefined });
    expect(plan(null, { action: 'reset', id: 'reader' })).toMatchObject({ ok: false });
  });

  test('an unknown id is refused', () => {
    expect(plan(null, { action: 'disable', id: 'nope' })).toMatchObject({ ok: false, reason: expect.stringContaining("'nope'") });
  });
});

describe('#1640 policy form', () => {
  test('reads lines into a policy', () => {
    const r = policyFromForm({ id: 'a', name: 'N', effect: 'deny', subjects: 'role:editor\nanyone', resources: 'page:Secret*', actions: 'page-edit\npage-read', condition: '' });
    expect(r).toEqual({ ok: true, policy: { id: 'a', name: 'N', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }, { type: 'anyone' }], resources: [{ type: 'page', pattern: 'Secret*' }], actions: ['page-edit', 'page-read'] } });
  });

  test('refuses bad effect, bad JSON condition and no actions', () => {
    expect(policyFromForm({ id: 'a', effect: 'maybe', subjects: 'anyone', resources: 'page:*', actions: 'page-read' })).toMatchObject({ ok: false });
    expect(policyFromForm({ id: 'a', effect: 'allow', subjects: 'anyone', resources: 'page:*', actions: 'page-read', condition: '{nope' })).toMatchObject({ ok: false });
    expect(policyFromForm({ id: 'a', effect: 'allow', subjects: 'anyone', resources: 'page:*', actions: '' })).toMatchObject({ ok: false });
    expect(policyFromForm({ id: 'a', effect: 'allow', subjects: 'anyone', actions: 'page-read' })).toMatchObject({ ok: false, reason: expect.stringContaining('resource') });
  });

  test('an edit keeps fields the form does not show', () => {
    const r = policyFromForm({ id: 'a', effect: 'allow', subjects: 'anyone', resources: 'page:*', actions: 'page-read' }, { id: 'a', effect: 'allow', extra: 1 });
    expect(r).toMatchObject({ ok: true, policy: { extra: 1 } });
  });
});
