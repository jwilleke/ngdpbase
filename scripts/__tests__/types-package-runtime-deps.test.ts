/**
 * `npm run build:types-package` must be able to run (#2657).
 *
 * The builder ships src/utils/pageFrontmatter.js and refuses to build when a
 * shipped file imports a package core's package.json does not declare under
 * `dependencies`. js-yaml sat only under `overrides`, so the build died with
 * "needs js-yaml at run time".
 */
import fs from 'fs';
import { builtinModules } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SHIPPED = ['src/utils/pageFrontmatter.ts'];

function barePackages(file: string): string[] {
  const text = fs.readFileSync(path.join(REPO, file), 'utf8');
  const names = ts.preProcessFile(text, true, true).importedFiles.map((f) => f.fileName)
    .filter((s) => !s.startsWith('.') && !s.startsWith('node:') && !builtinModules.includes(s));
  return names.map((s) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]));
}

describe('#2657 — shipped files only import declared dependencies', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));

  test.each(SHIPPED)('%s imports only packages in dependencies', (file) => {
    const missing = barePackages(file).filter((n) => !(n in (pkg.dependencies ?? {})));
    expect(missing).toEqual([]);
  });

  test('js-yaml is among them', () => {
    expect(barePackages('src/utils/pageFrontmatter.ts')).toContain('js-yaml');
  });
});
