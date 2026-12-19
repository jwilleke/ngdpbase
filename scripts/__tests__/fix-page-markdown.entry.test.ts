/**
 * #1347 — `fix-page-markdown` runs when it is started by its compiled name.
 *
 * The compiled script is `dist/scripts/fix-page-markdown.js`. Its entry guard
 * only matched the `.ts` name, so `node dist/scripts/fix-page-markdown.js
 * --steps list` printed nothing and exited 0. The test starts the script
 * through a wrapper named `fix-page-markdown.js`, so `process.argv[1]` ends
 * `.js` as it does for the compiled file.
 */

import { execFileSync } from 'child_process';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');
const SCRIPT = path.join(ROOT, 'scripts', 'fix-page-markdown.ts');

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix1347-'));
});
afterEach(async () => {
  await fs.remove(dir);
});

function run(entryName: string, args: string[]): string {
  const entry = path.join(dir, entryName);
  fs.writeFileSync(entry, `import ${JSON.stringify(pathToFileURL(SCRIPT).href)};\n`);
  return execFileSync(TSX, [entry, ...args], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
}

describe('fix-page-markdown entry guard', () => {
  it('lists the steps when started by its compiled .js name', () => {
    expect(run('fix-page-markdown.js', ['--steps', 'list'])).toContain('jspwiki-headings:');
  });

  it('still lists the steps when started by its .ts name', () => {
    expect(run('fix-page-markdown.ts', ['--steps', 'list'])).toContain('jspwiki-headings:');
  });
});
