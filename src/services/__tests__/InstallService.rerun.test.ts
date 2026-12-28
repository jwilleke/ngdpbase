/**
 * #3169 second step: the admin screen re-runs the setup decisions. `planRerun`
 * turns the submitted answers into the writes to make, from the same
 * INSTALL_DECISIONS table the install form uses. Nothing here writes.
 */
import { describeRerun, planRerun } from '../InstallService.js';

type Config = Record<string, unknown>;

const CATEGORIES = {
  general: { storageLocation: { privatestore: 'pages/vaults/{user}/default/' }, encrypt: false },
  system: { storageLocation: { defaultstore: 'pages/' } },
  journal: { storageLocation: { privatestore: 'journal/vaults/{user}/' }, encrypt: true }
};

/** A config reader like ConfigurationManager's: what is in force, and what the site's own file holds. */
function reader(inForce: Config = {}, own: Config = {}) {
  const props: Config = { 'ngdpbase.system-category': CATEGORIES, ...inForce };
  return {
    getProperty: (key: string, fallback?: unknown): unknown => (key in props ? props[key] : fallback),
    getCustomProperty: (key: string): unknown => own[key] ?? null
  };
}

const PW = 'ngdpbase.user.security.password-min-length';
const REG = 'ngdpbase.application.registration';
const CAT = 'ngdpbase.system-category';

describe('planRerun (#3169)', () => {
  test('a blank, whitespace or missing answer leaves the setting as it is, never back to the default', () => {
    const config = reader({ [PW]: 12, [REG]: false });
    expect(planRerun({ passwordMinLength: '', selfRegistration: '   ' }, config)).toEqual([]);
    expect(planRerun({}, config)).toEqual([]);
    expect(planRerun(undefined, config)).toEqual([]);
    expect(planRerun({ encrypt: { general: '', journal: '' } }, config)).toEqual([]);
  });

  test('a changed answer is one write for its key', () => {
    const changes = planRerun({ passwordMinLength: '12', selfRegistration: 'off' }, reader({ [PW]: 6, [REG]: true }));
    expect(changes.map((c) => [c.key, c.value])).toEqual([[PW, 12], [REG, false]]);
  });

  test('an answer that resolves to the current value writes nothing, however it is spelled', () => {
    const config = reader({ [PW]: 8, [REG]: false });
    expect(planRerun({ passwordMinLength: ' 8 ', selfRegistration: ' OFF ' }, config)).toEqual([]);
    // Nothing set yet: the shipped values (6 and on) are what is in force.
    expect(planRerun({ passwordMinLength: '6', selfRegistration: 'on' }, reader())).toEqual([]);
  });

  test('encryption writes only the categories that change, over the site\'s own entries', () => {
    const own = { [CAT]: { journal: { encrypt: true, shareMaxDays: 7 } } };
    const changes = planRerun({ encrypt: { general: 'on', journal: 'on' } }, reader({}, own));
    expect(changes).toHaveLength(1);
    expect(changes[0].key).toBe(CAT);
    expect(changes[0].value).toEqual({ journal: { encrypt: true, shareMaxDays: 7 }, general: { encrypt: true } });
  });

  test('encryption already as asked writes nothing', () => {
    expect(planRerun({ encrypt: { general: 'off', journal: 'on' } }, reader())).toEqual([]);
  });

  test('an unknown decision id is refused', () => {
    expect(() => planRerun({ passwordMinLenght: '12' }, reader())).toThrow(/Unknown setup decision: passwordMinLenght/);
  });

  test('the second factor is a first sign-in hand-off, so it is not a re-run decision', () => {
    expect(() => planRerun({ adminSecondFactor: 'now' }, reader())).toThrow(/adminSecondFactor/);
  });

  test('one answer that fails resolve refuses the whole set', () => {
    expect(() => planRerun({ passwordMinLength: '12', selfRegistration: 'maybe' }, reader())).toThrow(/Self-registration/);
    expect(() => planRerun({ passwordMinLength: '3' }, reader())).toThrow(/Password minimum length/);
    expect(() => planRerun({ encrypt: { system: 'on' } }, reader())).toThrow(/no private store/);
  });
});

describe('describeRerun (#3169)', () => {
  test('lists the decisions the screen can change, each with what is in force now', () => {
    const steps = describeRerun(reader({ [PW]: 10, [REG]: false }));
    expect(steps.map((s) => s.id)).toEqual(['passwordMinLength', 'selfRegistration', 'encrypt']);
    expect(steps[0].current).toBe('10');
    expect(steps[1].current).toBe('off');
    expect(steps[2].categories).toEqual(['general', 'journal']);
    expect(steps[2].categoryCurrent).toEqual({ general: 'off', journal: 'on' });
  });
});
