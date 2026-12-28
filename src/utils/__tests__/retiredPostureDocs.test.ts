import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/**
 * #1850 — docs/security-posture.md and docs/audit-posture.md were absorbed into
 * the developer guides and deleted. Nothing tracked may name them again, or a
 * reader is sent to a file that is not there.
 */
const RETIRED = ['security-posture.md', 'audit-posture.md'];
// CHANGELOG.md is the history of what was; its past entries keep the old names.
const EXEMPT = new Set(['CHANGELOG.md', 'src/utils/__tests__/retiredPostureDocs.test.ts']);

describe('#1850 — the retired posture docs are gone and nothing points at them', () => {
  const root = process.cwd();
  const tracked = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' })
    .split('\n')
    .filter(Boolean);

  test('the retired files are deleted', () => {
    for (const name of RETIRED) {
      expect(fs.existsSync(path.join(root, 'docs', name))).toBe(false);
    }
  });

  test('no tracked file names a retired posture doc', () => {
    const hits: string[] = [];
    for (const file of tracked) {
      if (EXEMPT.has(file)) continue;
      const full = path.join(root, file);
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      const buf = fs.readFileSync(full);
      if (buf.includes(0)) continue;
      const text = buf.toString('utf8');
      for (const name of RETIRED) {
        if (text.includes(name)) hits.push(file + ': ' + name);
      }
    }
    expect(hits).toEqual([]);
  });

  test('the guides hold the absorbed rules and say they are the source of truth', () => {
    const security = fs.readFileSync(path.join(root, 'docs', 'guides', 'security-developer-guide.md'), 'utf8');
    const audit = fs.readFileSync(path.join(root, 'docs', 'guides', 'audit-developer-guide.md'), 'utf8');
    const readme = fs.readFileSync(path.join(root, 'docs', 'guides', 'README.md'), 'utf8');
    for (const id of ['P1', 'P2', ...Array.from({ length: 25 }, (_, i) => 'D' + (i + 1))]) {
      expect(security).toMatch(new RegExp('^### ' + id + ' — ', 'm'));
    }
    expect(audit).toMatch(/^## Audit posture$/m);
    expect(audit).toContain('<!-- AUTO:audit-coverage BEGIN -->');
    expect(readme).toMatch(/single source of truth/);
  });
});
