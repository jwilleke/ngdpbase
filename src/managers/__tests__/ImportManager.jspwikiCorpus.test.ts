/**
 * #1340 slice 3 — the conversion corpus through the real file importer.
 * File extensions choose the format, and the saved page body is checked.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ImportManager from '../ImportManager';
import PageManager, { type PageSaveResult } from '../PageManager';
import type { ActorContext } from '../../context/ActorContext';
import { CORPUS, KNOWN_GAPS, leaksIn } from '../../converters/ncm/__tests__/__fixtures__/jspwikiCorpus';

const IMPORTER = { username: 'importer', roles: ['admin'], isAuthenticated: true } as unknown as ActorContext;
const FORMATS = [
  { format: 'jspwiki', filename: 'Corpus.txt', entryPoint: 'jspwiki-import' },
  { format: 'markdown', filename: 'Corpus.md', entryPoint: 'convert' }
] as const;

// Markdown keeps these as written; they convert only when the source is declared JSPWiki (#3167).
const PRESERVED_IN_MARKDOWN = new Map<string, string[]>([
  ['footnote/number', ['[1] / [#1] footnote']],
  ['footnote/escape', ['~ escape']],
  ['core/link-dispatch', ['[1] / [#1] footnote']],
  ['core/footnote-ref', ['[1] / [#1] footnote']],
  ['core/footnote-anchor', ['[1] / [#1] footnote']],
  ['core/double-bracket-escape--tilde', ['~ escape']]
]);

// Representative saved bodies, so a conversion that drops content cannot pass by removing the leak.
const SAVED_EXAMPLES = new Map<string, Record<'jspwiki' | 'markdown', string>>([
  ['heading/h1', { jspwiki: '# Big\n\ntext\n', markdown: '# Big\n\ntext\n' }],
  ['emphasis/italic', { jspwiki: 'a *slanted* word\n', markdown: 'a *slanted* word\n' }],
  ['code/block', { jspwiki: 'before\n\n```\nline one\nline two\n```\nafter\n', markdown: 'before\n\n```\nline one\nline two\n```\n\nafter\n' }],
  ['list/star', { jspwiki: '- one\n- two\n', markdown: '- one\n- two\n' }],
  ['table/header-and-rows', { jspwiki: '||A||B\n|1|2\n', markdown: '||A||B\n|1|2\n' }],
  ['link/page', { jspwiki: 'see [PageName] here\n', markdown: 'see [PageName] here\n' }]
]);

describe('#1340 JSPWiki conversion corpus through ImportManager', () => {
  let dir: string;
  let im: ImportManager;
  let saved: string[];

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'jspwiki-corpus-import-'));
    const pm = new PageManager({ getManager: vi.fn(() => null) });
    vi.spyOn(pm, 'getPageMetadata').mockResolvedValue(null);
    vi.spyOn(pm, 'savePage').mockImplementation(async (name, content) => {
      saved.push(content);
      return { name, content } as PageSaveResult;
    });
    im = new ImportManager({ getManager: vi.fn((name: string) => (name === 'PageManager' ? pm : null)) });
    await im.initialize();
  });

  afterAll(async () => {
    await im?.shutdown();
    if (dir) await fs.rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  for (const { format, filename, entryPoint } of FORMATS) {
    describe(format, () => {
      for (const entry of CORPUS) {
        test(entry.id, async () => {
          const file = path.join(dir, filename);
          await fs.writeFile(file, entry.input);
          saved = [];
          const result = await im.importSinglePage(file, { sourceDir: dir, actorContext: IMPORTER });

          expect(result?.format).toBe(format);
          expect(result?.written).toBe(true);
          expect(saved).toHaveLength(1);
          const output = saved[0];
          let leaks = leaksIn(output, entryPoint);

          if (format === 'markdown' && PRESERVED_IN_MARKDOWN.has(entry.id)) {
            const preserved = PRESERVED_IN_MARKDOWN.get(entry.id);
            for (const leak of preserved) expect(leaks).toContain(leak);
            leaks = leaks.filter((leak) => !preserved.includes(leak));
          }

          const gap = KNOWN_GAPS[entry.id + ':' + entryPoint];
          if (gap) {
            expect(leaks, entry.id + ' is converted now, or leaks something else: fix its KNOWN_GAPS entry').toContain(gap.leak);
          } else {
            expect(leaks, entry.construct + ' survived ' + format + ' file import').toEqual([]);
          }

          const example = SAVED_EXAMPLES.get(entry.id);
          if (example) expect(output).toBe(example[format]);
        });
      }
    });
  }
});
