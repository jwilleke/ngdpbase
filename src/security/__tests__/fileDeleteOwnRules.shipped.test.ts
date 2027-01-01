/**
 * #3317: who may delete a file comes from the file itself (its category, its
 * owner and the author-lock), exactly as for a page. The shipped
 * `editor-permissions` held `asset-delete` on every page, so an editor deleted
 * a file in a category where it could not delete a page (a pushed one, or
 * another author's self-managed one).
 *
 * Run against the SHIPPED policies (core plus the journal add-on), with a real
 * PolicyEvaluator, PolicyDecisionPoint and PolicyInformationPoint. A file is
 * asked `asset-delete` where a page is asked `page-delete` (kind `file`).
 */

import fs from 'fs';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import { formatPrivatePageName, SHARED_FOLDER_OWNER } from '../../utils/privateStorePath';
import { markSubject } from '../../context/coreMint';

const read = (rel: string) => JSON.parse(fs.readFileSync(path.join(__dirname, '../../../', rel), 'utf8')) as Record<string, unknown>;
const core = read('config/app-default-config.json');
const journal = read('addons/journal/config/default-config.json');
const shipped: Record<string, unknown> = {
  ...core,
  'ngdpbase.access.policies': [...(core['ngdpbase.access.policies'] as unknown[]), ...(journal['ngdpbase.access.policies'] as unknown[])],
  'ngdpbase.system-category': { ...(core['ngdpbase.system-category'] as object), ...(journal['ngdpbase.system-category'] as object) }
};

/** The stub role store: the roles each account holds. The PDP asks the PIP, which reads them, for every decision. */
const HELD: Record<string, string[]> = {};
const user = (username: string, roles: string[]) => {
  HELD[username] = roles;
  return markSubject({ username, roles, isAuthenticated: true });
};
const editor = user('erin', ['editor', 'vault-owner']);
const otherEditor = user('eli', ['editor', 'vault-owner']);
const contributor = user('carl', ['contributor', 'vault-owner']);
const admin = user('ada', ['admin', 'vault-owner']);
const reader = user('rita', ['reader', 'vault-owner']);
const userAdmin = user('uma', ['user-admin', 'vault-owner']);
const executive = user('xena', ['executive', 'vault-owner']);
const demoAdmin = user('dan', ['demo-admin', 'vault-owner']);
const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });
const WHO = [editor, otherEditor, contributor, admin, reader, userAdmin, executive, demoAdmin, anonymous];
const meta = (category: string | undefined, author: string, extra: Record<string, unknown> = {}) =>
  ({ title: 'P', uuid: 'u1', lastModified: '', ...(category ? { 'system-category': category } : {}), author, ...extra });

describe('a file is deleted by the rules of the file itself (#3317, shipped policies)', () => {
  let pip: PolicyInformationPoint;

  beforeEach(async () => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: { getProperty: (key: string, def: unknown) => (key in shipped ? shipped[key] : def) },
      ValidationManager: { getDefaultSystemCategory: () => 'general' },
      AuditManager: { logAuditEvent: () => Promise.resolve() },
      ShareManager: { isEncryptedVault: () => Promise.resolve(false) },
      UserManager: { getUser: (name: string) => Promise.resolve(name in HELD ? { username: name, isActive: true } : null) },
      RoleManager: { resolveUserRoles: (_ctx: unknown, name: string) => Promise.resolve(HELD[name] ?? []) }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    const evaluator = new PolicyEvaluator(engine);
    const pdp = new PolicyDecisionPoint(engine);
    managers.PolicyEvaluator = evaluator;
    managers.PolicyDecisionPoint = pdp;
    await evaluator.initialize();
    pip = new PolicyInformationPoint(engine);
    await pip.initialize();
    managers.PolicyInformationPoint = pip;
  });

  const asPage = (who: unknown, action: string, metadata: unknown, name = 'P') => pip.pageAffordanceFor(who, name, action, metadata);
  const asFile = (who: unknown, action: string, metadata: unknown, name = 'P') => pip.pageAffordanceFor(who, name, action, metadata, 'file');

  test('a file and a page with the same category, owner and author-lock give the same delete decision for every role', async () => {
    const categories = ['general', 'capture', 'user-profile', 'journal', 'system', 'documentation', 'addon', 'shared', undefined];
    const owners = ['erin', 'carl', 'system'];
    const locks = [{}, { 'author-lock': true }];
    const differ: string[] = [];
    let allowed = 0;
    for (const who of WHO) {
      for (const category of categories) {
        for (const owner of owners) {
          for (const lock of locks) {
            for (const action of ['edit', 'delete']) {
              const metadata = meta(category, owner, lock);
              const page = await asPage(who, action, metadata);
              if (page) allowed++;
              if (page !== await asFile(who, action, metadata)) {
                differ.push(`${who.roles[0]} ${action} ${category ?? 'no category'} by ${owner}${'author-lock' in lock ? ' locked' : ''}: page ${page}`);
              }
            }
          }
        }
      }
    }
    expect(allowed).toBeGreaterThan(40);
    expect(differ).toEqual([]);
  });

  test('an editor deletes no file in a pushed category, as it deletes no page there', async () => {
    for (const category of ['system', 'documentation', 'addon']) {
      expect(await asPage(editor, 'delete', meta(category, 'system'))).toBe(false);
      expect(await asFile(editor, 'delete', meta(category, 'system'))).toBe(false);
      expect(await asFile(admin, 'delete', meta(category, 'system'))).toBe(true);
    }
  });

  test("an editor deletes no file in another author's self-managed category; the author and an administrator do", async () => {
    for (const category of ['capture', 'user-profile', 'journal']) {
      expect(await asFile(editor, 'delete', meta(category, 'eli'))).toBe(false);
      expect(await asFile(otherEditor, 'delete', meta(category, 'eli'))).toBe(true);
      expect(await asFile(admin, 'delete', meta(category, 'eli'))).toBe(true);
    }
  });

  test('an editor still deletes a file in the general category, and in a shared folder as for a page', async () => {
    expect(await asFile(editor, 'delete', meta('general', 'eli'))).toBe(true);
    const name = formatPrivatePageName(SHARED_FOLDER_OWNER, 'default', 'Notes');
    for (const who of WHO) {
      expect(await asFile(who, 'delete', meta('general', 'eli'), name)).toBe(await asPage(who, 'delete', meta('general', 'eli'), name));
    }
  });
});
