/**
 * Whether the site uses shared folders (#3066): `ngdpbase.shared-folders.enabled`,
 * on unless the site set it to false, so a site that never set it keeps its folders.
 */
import { sharedFoldersEnabled } from '../sharedFoldersEnabled';

const engineWith = (value: unknown, present = true) => ({
  getManager: (n: string) => (n === 'ConfigurationManager'
    ? { getProperty: (k: string, d: unknown) => (present && k === 'ngdpbase.shared-folders.enabled' ? value : d) }
    : null)
});

describe('sharedFoldersEnabled (#3066)', () => {
  test.each([
    ['not set', undefined, false, true],
    ['true', true, true, true],
    ['"true"', 'true', true, true],
    ['false', false, true, false],
    ['"false"', 'false', true, false],
    ['"FALSE" with spaces', ' FALSE ', true, false]
  ])('%s', (_what, value, present, expected) => {
    expect(sharedFoldersEnabled(engineWith(value, present))).toBe(expected);
  });

  test('with no configuration manager the folders stay on', () => {
    expect(sharedFoldersEnabled({ getManager: () => null })).toBe(true);
  });
});
