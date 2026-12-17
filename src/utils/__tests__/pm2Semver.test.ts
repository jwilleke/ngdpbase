/**
 * #2830 — no semver below 7.8.6 is locked, including the copy pm2 pins.
 */
import fs from 'fs-extra';
import path from 'path';

const lock = fs.readJsonSync(path.join(__dirname, '../../../package-lock.json')) as { packages: Record<string, { version?: string }> };

const atLeast = (version: string, floor: [number, number, number]): boolean => {
  const [a, b, c] = version.split('.').map((n) => parseInt(n, 10));
  return a !== floor[0] ? a > floor[0] : b !== floor[1] ? b > floor[1] : c >= floor[2];
};

describe('#2830 — semver in package-lock.json', () => {
  test('every locked semver is 7.8.6 or later', () => {
    const copies = Object.entries(lock.packages).filter(([p]) => p === 'node_modules/semver' || p.endsWith('/node_modules/semver'));
    expect(copies.length).toBeGreaterThan(0);
    const old = copies.filter(([, v]) => !atLeast(v.version ?? '0.0.0', [7, 8, 6])).map(([p, v]) => `${p}@${v.version}`);
    expect(old).toEqual([]);
  });

  test('pm2 has no nested semver of its own', () => {
    expect(lock.packages['node_modules/pm2/node_modules/semver']).toBeUndefined();
  });
});
