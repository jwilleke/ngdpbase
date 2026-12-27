/**
 * Server code writes no inline `<script>` body into cached HTML (#1733).
 *
 * A strict `script-src` (#1705) blocks every inline script that has no
 * per-response nonce, and cached page HTML cannot carry one. Each writer
 * moves its script into a static file under `public/js/` (loaded by
 * `<script src>`, data passed as `data-` attributes), one pull request each.
 *
 * `REMAINING` names the writers not yet moved, with how many each holds. The
 * test is exact in both directions: a new writer, or a second one in a listed
 * file, fails it; a moved writer fails it until its line is deleted here. When
 * `REMAINING` is empty the guard has no exceptions, which is what #1733 asks for.
 *
 * Sabotage: add `` `<script>run()</script>` `` to `src/plugins/TabsPlugin.ts`
 * and this goes red naming the file (the sabotage test below does it in memory).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { inlineScriptWriters, inlineScriptWriterCounts } from './__fixtures__/inlineScriptWriters';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '../..');

/** Not yet moved to a static file. Delete a line in the pull request that moves it. */
const REMAINING: Record<string, number> = {
  'src/plugins/FootnotesPlugin.ts': 1,
  'src/plugins/CommentsPlugin.ts': 1,
  'src/parsers/handlers/WikiFormHandler.ts': 1,
  'addons/calendar/plugins/CalendarPlugin.ts': 1,
  'addons/feeds/src/DataFeedPlugin.ts': 1,
  'src/routes/WikiRoutes.ts': 1
};

describe('the guard reads literals, not prose (#1733)', () => {
  test('finds an inline script in a string, a template and a template with holes', () => {
    expect(inlineScriptWriters('a.ts', 'const a = \'<script>run()</script>\';')).toEqual(['<script>']);
    expect(inlineScriptWriters('a.ts', 'const a = `\n<script>run()</script>`;')).toEqual(['<script>']);
    expect(inlineScriptWriters('a.ts', 'const a = `<script nonce="${n}">${body}</script>`;')).toHaveLength(1);
    expect(inlineScriptWriters('a.ts', 'const a = `<script type="module">${body}</script>`;')).toHaveLength(1);
  });

  test('a script loaded from a file is not a writer', () => {
    expect(inlineScriptWriters('a.ts', 'const a = \'<script src="/js/tabs-persist.js"></script>\';')).toEqual([]);
    expect(inlineScriptWriters('a.ts', 'const a = `<script src="${url}" defer></script>`;')).toEqual([]);
  });

  test('a data block is not a writer: JSON and JSON-LD are never run, whatever the policy', () => {
    expect(inlineScriptWriters('a.ts', 'const a = `<script type="application/ld+json">${json}</script>`;')).toEqual([]);
    expect(inlineScriptWriters('a.ts', 'const a = \'<script type="application/json" id="d">{}</script>\';')).toEqual([]);
    expect(inlineScriptWriters('a.ts', 'const a = `<script id="d" type=\'application/json\'>${x}</script>`;')).toEqual([]);
  });

  test('a comment, a regex and a bare "<script" test are not writers', () => {
    expect(inlineScriptWriters('a.ts', '// a <script>run()</script> here\n/* <script> */ const r = /<script>/i;')).toEqual([]);
    expect(inlineScriptWriters('a.ts', 'if (value.includes(\'<script\')) throw new Error(\'no\');')).toEqual([]);
  });

  test('a writer inside a hole of another template is found', () => {
    expect(inlineScriptWriters('a.ts', 'const a = `<p>${`<script>x()</script>`}</p>`;')).toHaveLength(1);
  });
});

describe('server code writes no new inline script (#1733)', () => {
  test('exactly the listed writers remain', { timeout: 30_000 }, () => {
    expect(inlineScriptWriterCounts(ROOT)).toEqual(REMAINING);
  });

  test('sabotage: a new inline script in TabsPlugin or any moved writer is found', () => {
    const file = path.join(ROOT, 'src/plugins/TabsPlugin.ts');
    const real = fs.readFileSync(file, 'utf8');
    expect(inlineScriptWriters(file, real)).toEqual([]);
    expect(inlineScriptWriters(file, `${real}\nconst x = \`<script>run()</script>\`;`)).toHaveLength(1);
  });
});
