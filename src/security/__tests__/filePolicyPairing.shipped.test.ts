/**
 * #3274, write pairing. Decision by jwilleke (2026-12-28): an editor who may
 * edit pages in a category may also edit and delete files in that category,
 * under the same rules as pages (author-lock and the same permission walk).
 *
 * Run against the SHIPPED policies (core plus the journal add-on), a real
 * PolicyEvaluator, PolicyDecisionPoint and PolicyInformationPoint. A file
 * record is asked `asset-edit` and `asset-delete` where a page is asked
 * `page-edit` and `page-delete` (kind `file`); the category write policies
 * must hold both names, or an editor who edits a page in a category is
 * refused a file there.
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
const contributor = user('carl', ['contributor', 'vault-owner']);
const admin = user('ada', ['admin', 'vault-owner']);
const reader = user('rita', ['reader', 'vault-owner']);
const userAdmin = user('uma', ['user-admin', 'vault-owner']);
const executive = user('xena', ['executive', 'vault-owner']);
const anonymous = markSubject({ username: 'Anonymous', roles: ['anonymous'], isAuthenticated: false });
const meta = (category: string | undefined, author = 'system') =>
  ({ title: 'P', uuid: 'u1', lastModified: '', ...(category ? { 'system-category': category } : {}), author });

describe('a file follows the page write policies of its category (#3274, shipped policies)', () => {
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

  const asPage = (who: unknown, action: string, metadata: unknown, name = 'P') =>
    pip.pageAffordanceFor(who, name, action, metadata);
  const asFile = (who: unknown, action: string, metadata: unknown, name = 'P') =>
    pip.pageAffordanceFor(who, name, action, metadata, 'file');

  test('an editor edits and deletes a file in the general category; so does a page', async () => {
    expect(await asPage(editor, 'edit', meta('general'))).toBe(true);
    expect(await asFile(editor, 'edit', meta('general'))).toBe(true);
    expect(await asFile(editor, 'delete', meta('general'))).toBe(true);
    expect(await asFile(editor, 'edit', meta(undefined))).toBe(true);
  });

  test('a contributor edits a file in the general category but may not delete it, as with a page', async () => {
    expect(await asFile(contributor, 'edit', meta('general'))).toBe(true);
    expect(await asFile(contributor, 'delete', meta('general'))).toBe(false);
  });

  test('a user with no page write on the category edits and deletes no file there', async () => {
    for (const who of [reader, userAdmin, executive, anonymous]) {
      expect(await asPage(who, 'edit', meta('general'))).toBe(false);
      expect(await asFile(who, 'edit', meta('general'))).toBe(false);
      expect(await asFile(who, 'delete', meta('general'))).toBe(false);
    }
  });

  test('a self-managed category is author-locked for a file as for a page', async () => {
    for (const category of ['capture', 'user-profile', 'journal']) {
      expect(await asFile(editor, 'edit', meta(category, 'erin'))).toBe(true);
      expect(await asFile(editor, 'delete', meta(category, 'erin'))).toBe(true);
      expect(await asFile(contributor, 'edit', meta(category, 'carl'))).toBe(true);
      expect(await asFile(editor, 'edit', meta(category, 'carl'))).toBe(false);
      expect(await asFile(contributor, 'edit', meta(category, 'erin'))).toBe(false);
      for (const action of ['edit', 'delete']) expect(await asFile(admin, action, meta(category, 'erin'))).toBe(true);
    }
  });

  test('a person in a shared folder edits and deletes a file there as a page', async () => {
    const name = formatPrivatePageName(SHARED_FOLDER_OWNER, 'default', 'Notes');
    for (const who of [reader, contributor, editor]) {
      for (const action of ['edit', 'delete']) {
        expect(await asFile(who, action, meta('general'), name)).toBe(await asPage(who, action, meta('general'), name));
      }
    }
  });

  test('wherever a role may edit or delete a page it may a file: no category is left out', async () => {
    const categories = ['general', 'capture', 'user-profile', 'journal', 'system', 'documentation', 'addon', 'shared', undefined];
    const refused: string[] = [];
    let paired = 0;
    for (const who of [editor, contributor, admin, reader, userAdmin, executive, anonymous]) {
      for (const category of categories) {
        for (const action of ['edit', 'delete']) {
          // The author is the caller, so a self-managed category's author-lock is met.
          const metadata = meta(category, who.username);
          if (await asPage(who, action, metadata)) {
            paired++;
            if (!(await asFile(who, action, metadata))) refused.push(`${who.roles[0]} / ${category ?? 'no category'} / ${action}`);
          }
        }
      }
    }
    expect(paired).toBeGreaterThan(20);
    expect(refused).toEqual([]);
  });
});
