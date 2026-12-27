/**
 * Finds the places server code writes an inline `<script>` body into HTML (#1733).
 *
 * That HTML is cached and shared across requests, so no per-response nonce can
 * be on it, and a strict `script-src` (#1705) would block the script. The
 * answer is a static file under `public/js/` loaded by `<script src>`, with the
 * page's data passed as `data-` attributes.
 *
 * It reads string literals and template literals only, through the TypeScript
 * parser, so a comment or a regex that names `<script>` is not a writer. A
 * template with `${}` holes is read as one text with each hole replaced by a
 * placeholder, so `<script nonce="${n}">` is seen whole.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { inlineScripts } from './viewCspContract';

/** Inline-script tags written by string and template literals in one source file. */
export function inlineScriptWriters(file: string, text: string): string[] {
  const kind = /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const found: string[] = [];
  const read = (literal: string) => found.push(...inlineScripts(literal));
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      read(node.text);
    } else if (ts.isTemplateExpression(node)) {
      read([node.head.text, ...node.templateSpans.map(s => `\u0000${s.literal.text}`)].join(''));
      // A hole may hold another literal that writes a script.
      node.templateSpans.forEach(s => visit(s.expression));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', '__fixtures__', 'public', '.worktrees']);

/** Server source files that can write HTML: `src/` and every add-on, tests and built output left out. */
export function writerSourceFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) walk(full);
      } else if (/\.ts$/.test(entry.name) && !/\.(d|test)\.ts$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  for (const top of ['src', 'addons']) walk(path.join(root, top));
  return out.sort();
}

/** Repo-relative path, how many inline-script writers it holds, for every file that holds any. */
export function inlineScriptWriterCounts(root: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of writerSourceFiles(root)) {
    const n = inlineScriptWriters(file, fs.readFileSync(file, 'utf8')).length;
    if (n > 0) counts[path.relative(root, file)] = n;
  }
  return counts;
}
