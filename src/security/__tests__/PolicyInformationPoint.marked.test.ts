/**
 * #3116 step 1: every subject core builds carries core's mark, and a copy
 * does not, so the managers' entry can tell the two apart.
 */
import PolicyInformationPoint from '../PolicyInformationPoint';
import { isCoreMinted } from '../../context/coreMint';
import { jobContextFromRequest, toPermissionSubject } from '../../context/JobContext';
import { ANONYMOUS_SUBJECT, SYSTEM_PRINCIPAL_KEY } from '../../managers/UserManager';

function makePip() {
  const engine = {
    getManager: (name: string): unknown => {
      if (name === 'ConfigurationManager') return { getProperty: (k: string, d: unknown) => (k === SYSTEM_PRINCIPAL_KEY ? 'svc' : d), getResolvedDataPath: () => '/tmp/ngdp-pip-marked-test', isInitialized: () => true };
      if (name === 'UserManager') return { getUser: async (u: string) => (u === 'jim' ? { username: u, isActive: true } : null) };
      if (name === 'RoleManager') return { resolveUserRoles: async () => ['editor'] };
      if (name === 'PolicyDecisionPoint') return { namesJob: (j: string) => j === 'nightly' };
      return undefined;
    }
  };
  return new PolicyInformationPoint(engine as never);
}

describe('subjects core builds are marked (#3116)', () => {
  const pip = makePip();

  test('the anonymous, system and account subjects', async () => {
    expect(isCoreMinted(pip.anonymousSubject())).toBe(true);
    expect(isCoreMinted(pip.systemSubject())).toBe(true);
    expect(isCoreMinted(await pip.subjectFor('jim'))).toBe(true);
    expect(isCoreMinted(ANONYMOUS_SUBJECT)).toBe(true);
  });

  test('every subject resolveSubjectNow returns', async () => {
    expect(isCoreMinted(await pip.resolveSubjectNow('svc', 'nightly'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow('svc'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow('jim'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow('nobody'))).toBe(true);
  });

  test('a job context becomes a marked subject', () => {
    const job = jobContextFromRequest({ username: 'jim' });
    expect(isCoreMinted(toPermissionSubject(job))).toBe(true);
  });

  test('a copy, and a literal, are not marked', () => {
    expect(isCoreMinted({ ...pip.anonymousSubject() })).toBe(false);
    expect(isCoreMinted({ username: 'alice', isAuthenticated: true })).toBe(false);
  });
});
