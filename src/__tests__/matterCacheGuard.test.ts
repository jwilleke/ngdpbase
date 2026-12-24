/**
 * No source file parses front matter through gray-matter's cache — #2423.
 *
 * gray-matter stores a file in its cache before it parses it and reads the
 * cache only when no options object is passed. A page whose front matter
 * cannot be parsed throws once; every later `matter(raw)` of the same text then
 * returns empty `data` with the whole file as the body, and no error. The page
 * loads with no metadata, so `private` and the ACL fields are lost.
 *
 * `matter(raw, {})` skips the cache both ways. This scans the server source for
 * a call of the gray-matter default import with fewer than two arguments, so
 * the next call site cannot reopen it. `matter.stringify(...)` is a different
 * function and is not a parse.
 *
 * Sabotage: change any `matter(x, {})` in `src` back to `matter(x)` and this
 * goes red, naming the file and line.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const ROOT = path.resolve(__dirname, '..', '..');

const isTestPath = (file: string) => /(^|\/)__tests__\//.test(file) || /\.test\.tsx?$/.test(file);

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') sourceFiles(full, out);
    } else if (/\.tsx?$/.test(entry.name) && !isTestPath(path.relative(ROOT, full))) {
      out.push(full);
    }
  }
  return out;
}

/** `file:line` of each call of the gray-matter import made with fewer than two arguments. */
function cachedMatterCalls(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const locals = new Set<string>();
  sf.forEachChild((node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === 'gray-matter' && node.importClause?.name) {
      locals.add(node.importClause.name.text);
    }
  });
  if (locals.size === 0) return [];
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && locals.has(node.expression.text) && node.arguments.length < 2) {
      found.push(`${path.relative(ROOT, file)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe('gray-matter is never called through its cache (#2423)', () => {
  test('the scanner flags matter(x) and ignores matter(x, {}) and matter.stringify', () => {
    const text = [
      "import matter from 'gray-matter';",
      'const a = matter(raw);',
      'const b = matter(',
      '  raw',
      ');',
      'const c = matter(raw, {});',
      'const d = matter.stringify(body, data);'
    ].join('\n');
    expect(cachedMatterCalls(path.join(ROOT, 'src/x.ts'), text)).toEqual(['src/x.ts:2', 'src/x.ts:3']);
  });

  test('no source file calls matter(x) with no options argument', () => {
    const files = [...sourceFiles(path.join(ROOT, 'src')), path.join(ROOT, 'mcp-server.ts')];
    const calls = files.flatMap((file) => cachedMatterCalls(file, fs.readFileSync(file, 'utf8')));
    expect(calls).toEqual([]);
  });
});
