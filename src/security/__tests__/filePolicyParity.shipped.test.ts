/**
 * #3274, policy parity: a file record is asked `asset-read` where a page is
 * asked `page-read`. Run against the SHIPPED policies (the site policies in
 * `config/` and `docs/` are these; a site's own live in its data folder and
 * are not read here), a reader with `page-read` on a category or folder must
 * not lose a file there because a policy names one and not the other.
 *
 * For every role the shipped policies name, in the public space and in the
 * person's own vault, and for every category they name: if the role may read
 * the page, it may read a file with the same front matter.
 */
import fs from 'fs';
import path from 'path';
import PolicyInformationPoint from '../PolicyInformationPoint';
import PolicyDecisionPoint from '../PolicyDecisionPoint';
import PolicyEvaluator from '../../managers/PolicyEvaluator';
import { formatPrivatePageName } from '../../utils/privateStorePath';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const policies = shipped['ngdpbase.access.policies'] as Array<{
  subjects?: Array<{ type: string; value: string }>;
  resources?: Array<{ type: string; pattern: string }>;
}>;

const roles = [...new Set(policies.flatMap(p => (p.subjects ?? []).filter(s => s.type === 'role').map(s => s.value)))].sort();
const categories = [...new Set([
  'general',
  ...policies.flatMap(p => (p.resources ?? []).filter(r => r.type === 'system-category').map(r => r.pattern))
])].sort();

/** The stub role store: the roles the caller under test holds, set by `caller`. The PDP asks the PIP, which reads them, for every decision. */
const HELD: Record<string, string[]> = {};

describe('the shipped policies keep a file readable to whoever reads a page there (#3274)', () => {
  let pip: PolicyInformationPoint;

  beforeAll(async () => {
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key in shipped ? shipped[key] : def),
        getUnresolvedProperty: (key: string, def: unknown) => (key in shipped ? shipped[key] : def),
        getResolvedDataPath: () => '/tmp/ngdp-file-parity',
        isInitialized: () => true
      },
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

  const caller = (role: string): ActorContext => {
    const roles = role === 'anonymous' ? ['anonymous'] : [role, 'Authenticated', 'All'];
    HELD.molly = roles;
    return markSubject({
      username: 'molly',
      roles,
      isAuthenticated: role !== 'anonymous',
      // The role is the one under test; a person with a vault also holds vault-owner, covered by its own row.
      signIn: { aal: 2 }
    }) as never;
  };

  test('every shipped role reads a file wherever it reads a page: the public space and its own vault', async () => {
    expect(roles.length).toBeGreaterThan(5);
    const places = [
      ['public', 'Quarterly'],
      ['own vault', formatPrivatePageName('molly', 'default', 'Quarterly')]
    ];
    const hidden: string[] = [];
    let readable = 0;
    for (const role of roles) {
      for (const category of [...categories, undefined]) {
        for (const [place, name] of places) {
          const metadata = { title: 'Quarterly', uuid: 'u-1', lastModified: '', ...(category ? { 'system-category': category } : {}) } as never;
          const asPage = await pip.pageAffordanceFor(caller(role) as never, name, 'view', metadata);
          const asFile = await pip.pageAffordanceFor(caller(role) as never, name, 'view', metadata, 'file');
          if (asPage) readable++;
          if (asPage && !asFile) hidden.push(`${role} / ${category ?? 'no category'} / ${place}`);
        }
      }
    }
    expect(readable).toBeGreaterThan(20);
    expect(hidden).toEqual([]);
  });
});
