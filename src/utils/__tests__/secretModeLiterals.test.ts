/**
 * #2747 — a file or folder mode is asked of secretFileMode.ts, never written
 * as a literal, so the shared-group setting reaches every call site.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOTS = ['src', 'scripts'];
const HELPER = path.join('src', 'utils', 'secretFileMode.ts');

/** Octal literals that are not a mode given to a file or folder. */
const ALLOWED: Record<string, string[]> = {
  // A umask for the offline run: a mask that keeps the group bits for the shared group, not a file mode.
  [path.join('src', 'bootstrap-env.ts')]: ['0o007'],
  // A mask that copies the old page's own mode onto the temp file.
  [path.join('scripts', 'migrate-journal-pages.ts')]: ['0o7777'],
  // A zip entry's external attributes, written into the archive.
  [path.join('src', 'utils', 'zipArchive.ts')]: ['0o100644'],
  // A mask that copies the existing file's own mode.
  [path.join('src', 'managers', 'ConfigurationManager.ts')]: ['0o777']
};

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules' || p === path.join('src', 'test-support')) continue;
      out.push(...sources(p));
    } else if (/\.(ts|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\./.test(entry.name)) {
      out.push(p);
    }
  }
  return out;
}

test('no literal file or folder mode outside secretFileMode.ts', () => {
  const found: string[] = [];
  for (const file of ROOTS.flatMap(sources)) {
    if (file === HELPER) continue;
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\*|\/\/|\/\*)/.test(line)) return;
      for (const literal of line.match(/\b0o[0-7]+\b/g) ?? []) {
        if (!ALLOWED[file]?.includes(literal)) found.push(`${file}:${i + 1} ${literal}`);
      }
    });
  }
  expect(found).toEqual([]);
});
