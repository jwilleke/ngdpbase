/**
 * Add-on dependency declarations come from a module the site does not control
 * (#2002): reading one never throws, and the reason built from one is bounded
 * and on one line.
 */

import { dependencyEntries, dependencyProblem, formatDependency } from '../addonDependencies';

describe('addonDependencies: hostile declarations', () => {
  test('a circular range is refused with a reason, not a throw', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const [entry] = dependencyEntries({ accommodation: circular });

    expect(() => formatDependency(entry)).not.toThrow();
    expect(dependencyProblem(entry, '1.0.0', true)).toMatch(/not a valid semver range/);
  });

  test('a BigInt range is refused with a reason, not a throw', () => {
    const [entry] = dependencyEntries({ accommodation: BigInt(1) });

    expect(() => formatDependency(entry)).not.toThrow();
    expect(dependencyProblem(entry, '1.0.0', true)).toMatch(/not a valid semver range/);
  });

  test('a declaration that throws when read is treated as none', () => {
    const throwing = new Proxy({}, { ownKeys: () => { throw new Error('boom'); } });
    const getter = { get accommodation(): string { throw new Error('boom'); } };

    expect(dependencyEntries(throwing)).toEqual([]);
    expect(dependencyEntries(getter)).toEqual([]);
  });

  test('a long range is cut in the reason', () => {
    const [entry] = dependencyEntries({ accommodation: 'x'.repeat(5000) });
    const reason = dependencyProblem(entry, '1.0.0', true) ?? '';

    expect(reason.length).toBeLessThan(400);
  });

  test('a version with a line break does not put one in the reason', () => {
    const [entry] = dependencyEntries({ accommodation: '^1' });
    const reason = dependencyProblem(entry, 'next\n[AddonsManager] forged line', true) ?? '';

    expect(reason).toMatch(/not a valid version/);
    expect(reason).not.toMatch(/[\r\n]/);
  });

  test('a range with a line break does not put one in the reason', () => {
    const [entry] = dependencyEntries({ accommodation: '^2\n[AddonsManager] forged' });
    const reason = dependencyProblem(entry, '1.0.0', true) ?? '';

    expect(reason).not.toMatch(/[\r\n]/);
  });
});
