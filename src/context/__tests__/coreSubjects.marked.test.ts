/**
 * #3116 — every subject core builds is marked as core's own (#2738's mark).
 *
 * The refusal at `decisionSubject` (a later step) can only tell a subject core
 * made from a hand-written `{ username, isAuthenticated: true }` if each core
 * builder marks what it returns, and each place that copies a marked subject
 * marks the copy again: the mark is a WeakSet entry, so `{ ...subject }` is
 * unmarked.
 */
import PolicyInformationPoint from '../../security/PolicyInformationPoint';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import { toPermissionSubject, jobContextFromSystem } from '../JobContext';
import { carryMark, isCoreMinted, markJobContext, markSubject } from '../coreMint';
import ParseContext from '../../parsers/context/ParseContext';
import type { WikiEngine } from '../../types/WikiEngine';

const SYSTEM_PRINCIPAL = 'sysbot';

function makeEngine() {
  const config = {
    getProperty: vi.fn((key: string, dv: unknown) => {
      if (key === 'ngdpbase.system.principal') return SYSTEM_PRINCIPAL;
      return dv;
    })
  };
  const users = { getUser: vi.fn(async (u: string) => (u === 'alice' ? { username: 'alice', isActive: true, email: 'a@example.test' } : null)) };
  const roles = { resolveUserRoles: vi.fn(async () => ['editor']) };
  const pdp = { namesJob: vi.fn((job: string) => job === 'nightly') };
  const managers: Record<string, unknown> = {
    ConfigurationManager: config,
    UserManager: users,
    RoleManager: roles,
    PolicyDecisionPoint: pdp
  };
  const engine = { getManager: vi.fn((name: string) => managers[name] ?? null) } as unknown as WikiEngine;
  return { engine, managers };
}

describe('#3116 the subjects core builds are marked', () => {
  let pip: PolicyInformationPoint;

  beforeEach(() => {
    const { engine, managers } = makeEngine();
    pip = new PolicyInformationPoint(engine);
    managers.PolicyInformationPoint = pip;
  });

  test('the anonymous visitor', () => {
    expect(isCoreMinted(pip.anonymousSubject())).toBe(true);
    expect(isCoreMinted(ANONYMOUS_SUBJECT)).toBe(true);
  });

  test('the system principal', () => {
    expect(isCoreMinted(pip.systemSubject())).toBe(true);
  });

  test('an active account, resolved now', async () => {
    const subject = await pip.subjectFor('alice');
    expect(subject).not.toBeNull();
    expect(isCoreMinted(subject)).toBe(true);
  });

  test('a job acting as the system principal, as itself, or as a visitor who no longer exists', async () => {
    expect(isCoreMinted(await pip.resolveSubjectNow(SYSTEM_PRINCIPAL))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow(SYSTEM_PRINCIPAL, 'nightly'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow('alice'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow('nobody'))).toBe(true);
    expect(isCoreMinted(await pip.resolveSubjectNow(undefined))).toBe(true);
  });

  test('the request subject the session carries, else the visitor', async () => {
    const asVisitor = await pip.currentSubject({ session: {} } as never);
    expect(isCoreMinted(asVisitor)).toBe(true);
    const asAlice = await pip.currentSubject({ session: { username: 'alice', isAuthenticated: true } } as never);
    expect(asAlice.username).toBe('alice');
    expect(isCoreMinted(asAlice)).toBe(true);
  });

  test('the subject a minted job context becomes', () => {
    expect(isCoreMinted(toPermissionSubject(markJobContext(jobContextFromSystem('sysbot', 'test'))))).toBe(true);
  });
});

describe('#3116 markSubject and carryMark', () => {
  test('markSubject marks the object itself, and does not freeze it', () => {
    const subject = { username: 'alice', roles: [], isAuthenticated: true };
    expect(markSubject(subject)).toBe(subject);
    expect(isCoreMinted(subject)).toBe(true);
    expect(Object.isFrozen(subject)).toBe(false);
  });

  test('a copy is unmarked until carryMark says it is a copy of a marked one', () => {
    const source = markSubject({ username: 'alice', roles: [], isAuthenticated: true });
    const copy = { ...source, privateStoreHandle: 'h' };
    expect(isCoreMinted(copy)).toBe(false);
    expect(isCoreMinted(carryMark(source, copy))).toBe(true);
  });

  test('carryMark never turns a literal into a marked subject', () => {
    const literal = { username: 'alice', roles: ['admin'], isAuthenticated: true };
    const copy = carryMark(literal, { ...literal });
    expect(isCoreMinted(copy)).toBe(false);
    expect(isCoreMinted(carryMark(null, { ...literal }))).toBe(false);
    expect(isCoreMinted(carryMark(undefined, { ...literal }))).toBe(false);
  });
});

describe('#3116 the places that copy or rebuild a subject carry the mark', () => {
  const engine = { getManager: () => null } as unknown as WikiEngine;

  test('ParseContext folds `userName` into a marked subject, and into a copy of a marked one', () => {
    const fromNothing = new ParseContext('', { pageName: 'P', userName: 'bob' } as never, engine);
    expect(fromNothing.wikiContext.userContext?.username).toBe('bob');
    expect(isCoreMinted(fromNothing.wikiContext.userContext)).toBe(true);

    const marked = markSubject({ roles: ['reader'], isAuthenticated: true });
    const fromMarked = new ParseContext('', { pageName: 'P', userName: 'bob', userContext: marked } as never, engine);
    expect(fromMarked.wikiContext.userContext?.username).toBe('bob');
    expect(isCoreMinted(fromMarked.wikiContext.userContext)).toBe(true);
  });

  test('ParseContext leaves a copy of a literal unmarked', () => {
    const literal = { roles: ['admin'], isAuthenticated: true };
    const ctx = new ParseContext('', { pageName: 'P', userName: 'bob', userContext: literal } as never, engine);
    expect(ctx.wikiContext.userContext?.username).toBe('bob');
    expect(isCoreMinted(ctx.wikiContext.userContext)).toBe(false);
  });
});
