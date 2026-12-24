/**
 * RoleManager.holdersOf (#1969): the accounts that hold a role, found through
 * the role records and the identity records they list, never through a
 * permission: `PolicyDecisionPoint.usersHolding('executive')` asks about a
 * permission and answers `[]` for a role name.
 */
import { roleManagerOver } from './__fixtures__/roleManagerOver';
import { jobContextFromSystem } from '../../context/JobContext';

const SYSTEM = jobContextFromSystem('system', 'test: who holds a role');

interface MockRole { '@id': string; namedPosition: string; organization: { '@id': string }; member?: { '@id': string }[] }

const roles: MockRole[] = [
  { '@id': 'r-admin', namedPosition: 'admin', organization: { '@id': 'o' }, member: [{ '@id': 'urn:uuid:root' }] },
  { '@id': 'r-exec', namedPosition: 'executive', organization: { '@id': 'o' }, member: [{ '@id': 'urn:uuid:ann' }, { '@id': 'urn:uuid:con' }, { '@id': 'urn:uuid:gone' }, { '@id': 'urn:uuid:bo' }] },
  { '@id': 'r-exec2', namedPosition: 'executive', organization: { '@id': 'o2' }, member: [{ '@id': 'urn:uuid:ann' }] },
  { '@id': 'r-none', namedPosition: 'treasurer', organization: { '@id': 'o' } }
];
const people: Record<string, { '@id': string; identifier: string } | null> = {
  'urn:uuid:root': { '@id': 'urn:uuid:root', identifier: 'root' },
  'urn:uuid:ann': { '@id': 'urn:uuid:ann', identifier: 'ann' },
  'urn:uuid:bo': { '@id': 'urn:uuid:bo', identifier: 'bo' },
  'urn:uuid:con': { '@id': 'urn:uuid:con', identifier: 'person:abc' },
  'urn:uuid:gone': null
};

function build(identityUp = true) {
  const identityManager = identityUp ? { getById: vi.fn(async (_ctx: unknown, id: string) => people[id] ?? null) } : null;
  const engine = { getManager: (n: string) => (n === 'IdentityManager' ? identityManager : null) };
  return roleManagerOver(engine, { list: vi.fn(async () => roles as never) });
}

describe('RoleManager.holdersOf (#1969)', () => {
  test('the usernames of the accounts that hold the named role, once each', async () => {
    expect((await build().holdersOf(SYSTEM, 'executive')).sort()).toEqual(['ann', 'bo']);
  });

  test('another role is not mixed in', async () => {
    expect(await build().holdersOf(SYSTEM, 'admin')).toEqual(['root']);
  });

  test('a contact with no account, and a member with no record, are left out', async () => {
    expect(await build().holdersOf(SYSTEM, 'executive')).not.toContain('person:abc');
  });

  test('a role nobody holds, an unknown role, or no identity store, gives none', async () => {
    expect(await build().holdersOf(SYSTEM, 'treasurer')).toEqual([]);
    expect(await build().holdersOf(SYSTEM, 'no-such-role')).toEqual([]);
    expect(await build(false).holdersOf(SYSTEM, 'executive')).toEqual([]);
  });
});
