/**
 * Who may read a `Profile:` page is a per-site setting (#2996): `ngdpbase.user-profile`,
 * `anonymous` (shipped) or `private` (signed-in users only).
 *
 * Run against the SHIPPED policies and configuration, a real PolicyEvaluator, PolicyDecisionPoint and
 * PolicyInformationPoint, as `categoryPolicies.shipped.test.ts` does. The page door, the page list
 * filter and the PDP's category question are the three readers of the rule.
 */

import fs from 'fs';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import type { Policy } from '../../types/Policy';
import { markSubject } from '../../context/coreMint';

const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '../../../', rel), 'utf8')) as Record<string, unknown>;
const shipped = read('config/app-default-config.json');

/** The stub role store: the roles each account holds. The PDP asks the PIP, which reads them, for every decision. */
const HELD: Record<string, string[]> = { rae: ['reader', 'vault-owner'], ada: ['admin', 'vault-owner'] };

const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });
const reader = markSubject({ username: 'rae', roles: ['reader', 'vault-owner'], isAuthenticated: true });
const admin = markSubject({ username: 'ada', roles: ['admin', 'vault-owner'], isAuthenticated: true });

const meta = (category: string, author = 'rae') => ({ title: 'P', uuid: 'u1', lastModified: '', 'system-category': category, author });
const profile = meta('user-profile');
const general = meta('general');

describe('read visibility of user-profile pages (#2996)', () => {
  let pip: PolicyInformationPoint;
  let pdp: PolicyDecisionPoint;
  let config: Record<string, unknown>;

  async function boot(overrides: Record<string, unknown> = {}): Promise<void> {
    config = { ...shipped, ...overrides };
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in config ? config[key] : def) },
      ValidationManager: { getDefaultSystemCategory: () => 'general' },
      AuditManager: { logAuditEvent: () => Promise.resolve() },
      ShareManager: { isEncryptedVault: () => Promise.resolve(false) },
      UserManager: { getUser: (name: string) => Promise.resolve(name in HELD ? { username: name, isActive: true } : null) },
      RoleManager: { resolveUserRoles: (_ctx: unknown, name: string) => Promise.resolve(HELD[name] ?? []) },
      PageManager: { checkPrivatePageAccess: async () => null }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    const evaluator = new PolicyEvaluator(engine);
    pdp = new PolicyDecisionPoint(engine);
    managers.PolicyEvaluator = evaluator;
    managers.PolicyDecisionPoint = pdp;
    await evaluator.initialize();
    pip = new PolicyInformationPoint(engine);
    await pip.initialize();
    managers.PolicyInformationPoint = pip;
  }

  const may = (subject: unknown, action: string, pageMetadata: unknown, pageName = 'Profile: rae') =>
    pip.checkPagePermissionWithContext({ pageName, userContext: subject, pageMetadata }, action);

  const listed = (subject: unknown, action = 'view') =>
    pip.filterAccessiblePages(subject, action, [
      { title: 'Profile: rae', metadata: profile },
      { title: 'Home', metadata: general }
    ]);

  describe('ngdpbase.user-profile: private', () => {
    beforeEach(() => boot({ 'ngdpbase.user-profile': 'private' }));

    test('an anonymous visitor cannot read a profile page, and still reads every other page', async () => {
      expect(await may(anonymous, 'view', profile)).toBe(false);
      expect(await may(anonymous, 'view', general, 'Home')).toBe(true);
    });

    test('a signed-in user reads it, and so does an administrator', async () => {
      expect(await may(reader, 'view', profile)).toBe(true);
      expect(await may(admin, 'view', profile)).toBe(true);
    });

    test('a page list and search show an anonymous visitor no profile page, and a signed-in user both (#1962)', async () => {
      expect(await listed(anonymous)).toEqual(['Home']);
      expect(await listed(reader)).toEqual(['Profile: rae', 'Home']);
    });

    test('the PDP names the category, so a sitemap can leave out just that one', () => {
      expect(pdp.categoriesDenying('page-read')).toEqual(['user-profile']);
    });

    test('the rule is among the policies in force, so the admin summary and the validator see it', () => {
      const rule = pdp.policies().find((p: Policy) => p.effect === 'deny' && (p.resources ?? []).some((r) => r.type === 'system-category' && r.pattern === 'user-profile'));
      expect(rule?.subjects).toEqual([{ type: 'role', value: 'anonymous' }]);
      expect(rule?.actions).toEqual(expect.arrayContaining(['page-read', 'asset-read']));
    });

    test('nothing is written to the configured policy list', () => {
      expect((config['ngdpbase.access.policies'] as Policy[]).some((p) => p.effect === 'deny' && (p.resources ?? []).some((r) => r.pattern === 'user-profile'))).toBe(false);
    });
  });

  describe.each([
    ['anonymous', { 'ngdpbase.user-profile': 'anonymous' }],
    ['unset', {}],
    ['a value that is not one of the two', { 'ngdpbase.user-profile': 'public' }]
  ])('ngdpbase.user-profile: %s', (_name, overrides) => {
    beforeEach(() => boot(overrides));

    test('everyone reads a profile page, as before', async () => {
      expect(await may(anonymous, 'view', profile)).toBe(true);
      expect(await may(reader, 'view', profile)).toBe(true);
      expect(await listed(anonymous)).toEqual(['Profile: rae', 'Home']);
    });

    test('no category is denied and no rule is added', () => {
      expect(pdp.categoriesDenying('page-read')).toEqual([]);
      expect(pdp.policies().length).toBe((shipped['ngdpbase.access.policies'] as unknown[]).length);
    });
  });

  describe('the shipped configuration', () => {
    test('declares the key with the default `anonymous` and a description', () => {
      expect(shipped['ngdpbase.user-profile']).toBe('anonymous');
      expect(String(shipped['_comment_user_profile'] ?? '')).toMatch(/private/);
      expect(String(shipped['_comment_user_profile'] ?? '')).toMatch(/anonymous/);
    });

    test('the key is read by code, so it is not a dead key (#1190)', () => {
      const source = fs.readFileSync(path.join(__dirname, '../PolicyDecisionPoint.ts'), 'utf8');
      expect(source).toContain("'ngdpbase.user-profile'");
    });
  });

  describe('a deny written by hand for a category', () => {
    test('is named by categoriesDenying, for anonymous only', async () => {
      const policies = [
        ...(shipped['ngdpbase.access.policies'] as Policy[]),
        { id: 'no-anon-capture', effect: 'deny', subjects: [{ type: 'role', value: 'anonymous' }], resources: [{ type: 'system-category', pattern: 'capture' }], actions: ['page-read'] },
        { id: 'no-editor-journal', effect: 'deny', subjects: [{ type: 'role', value: 'editor' }], resources: [{ type: 'system-category', pattern: 'journal' }], actions: ['page-read'] },
        { id: 'no-anyone-general-edit', effect: 'deny', subjects: [{ type: 'anyone' }], resources: [{ type: 'system-category', pattern: 'general' }], actions: ['page-edit'] }
      ];
      await boot({ 'ngdpbase.access.policies': policies });
      expect(pdp.categoriesDenying('page-read')).toEqual(['capture']);
    });
  });
});
