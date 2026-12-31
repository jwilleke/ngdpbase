/**
 * #3116 — a subject core did not make is refused at the door.
 *
 * A plain `{ username, isAuthenticated: true }` is a `PermissionSubject` by
 * shape; only the mark in `coreMint.ts` says core built it.
 */
import { decisionSubject } from '../ActorContext';
import { UnmarkedSubjectError, markSubject } from '../coreMint';
import { jobContextFromSystem } from '../JobContext';
import { ANONYMOUS_SUBJECT } from '../../managers/UserManager';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import logger from '../../utils/logger';
import { actor } from '../../test-support/actors';

describe('#3116 decisionSubject refuses an unmarked subject', () => {
  test('a literal is refused with a clear error', () => {
    expect(() => decisionSubject({ username: 'alice', roles: ['admin'], isAuthenticated: true })).toThrow(UnmarkedSubjectError);
  });

  test('a refusal logs decision.subject.refused with the username', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    expect(() => decisionSubject({ username: 'alice', roles: [], isAuthenticated: true })).toThrow(UnmarkedSubjectError);
    expect(warn).toHaveBeenCalledWith('decision.subject.refused', { reason: 'unmarked', username: 'alice' });
    warn.mockRestore();
  });

  test('what core marked, a job context and a missing subject pass', () => {
    const subject = markSubject({ username: 'alice', roles: [], isAuthenticated: true });
    expect(decisionSubject(subject)).toBe(subject);
    expect(decisionSubject(ANONYMOUS_SUBJECT)).toBe(ANONYMOUS_SUBJECT);
    expect(decisionSubject(jobContextFromSystem('System', 'test'))).toMatchObject({ username: 'System' });
    expect(decisionSubject(null)).toBeNull();
    expect(decisionSubject(undefined)).toBeUndefined();
  });

  test('a copy of a marked subject is unmarked, so it is refused', () => {
    const subject = markSubject({ username: 'alice', roles: [], isAuthenticated: true });
    expect(() => decisionSubject({ ...subject, username: 'bob' })).toThrow(UnmarkedSubjectError);
  });

  test('a string is refused like any subject core did not make', () => {
    expect(() => decisionSubject('alice' as never)).toThrow(UnmarkedSubjectError);
    expect(() => decisionSubject('' as never)).toThrow(UnmarkedSubjectError);
  });

  test('the test fixture builds a marked subject', () => {
    const who = actor('alice');
    expect(decisionSubject(who)).toBe(who);
  });

  test('the policy decision point refuses a literal', async () => {
    const pdp = await pdpOver({});
    await expect(pdp.decide({ username: 'alice', roles: ['admin'], isAuthenticated: true }, { action: 'page:edit' })).rejects.toThrow(UnmarkedSubjectError);
  });
});
