/**
 * #2558: the rules of a rename that need no store: which new names are
 * acceptable, how a page's text is rewritten, and what the review token binds.
 */
import AttachmentManager from '../../managers/AttachmentManager';
import { AttachmentRenameError, checkNewName, renameToken, rewriteAttachmentRefs, rewriteFileNameLinks } from '../attachmentRename';

const refused = (from: string, to: string) => {
  try { checkNewName(from, to); } catch (err) { return err as AttachmentRenameError; }
  throw new Error(`expected ${JSON.stringify(to)} to be refused`);
};

describe('checkNewName', () => {
  test('returns the trimmed name', () => {
    expect(checkNewName('notes.txt', '  minutes.txt ')).toBe('minutes.txt');
  });

  test('a change of case alone is a change, and a different extension case is allowed', () => {
    expect(checkNewName('notes.txt', 'Notes.txt')).toBe('Notes.txt');
    expect(checkNewName('notes.txt', 'notes.TXT')).toBe('notes.TXT');
  });

  test.each([
    ['', 'BAD_NAME'], ['   ', 'BAD_NAME'], ['.txt', 'BAD_NAME'], ["it's.txt", 'BAD_NAME'], ['say "hi".txt', 'BAD_NAME'],
    ['a/b.txt', 'BAD_NAME'], ['a\\b.txt', 'BAD_NAME'], ['a\u0000b.txt', 'BAD_NAME'], ['a\tb.txt', 'BAD_NAME'],
    [`${'x'.repeat(260)}.txt`, 'BAD_NAME'],
    ['notes.md', 'EXTENSION'], ['notes', 'EXTENSION'], ['notes.txt.exe', 'EXTENSION'],
    ['notes.txt', 'UNCHANGED'], [' notes.txt ', 'UNCHANGED']
  ])('%j is refused as %s', (to, code) => {
    expect(refused('notes.txt', to)).toMatchObject({ code });
  });

  test('every refusal says what to do next and repeats neither name', () => {
    for (const to of ['', "it's.txt", 'notes.md', 'notes.txt']) {
      const err = refused('notes.txt', to);
      expect(err.message).toMatch(/\b(choose|enter|use|keep)\b/i);
      expect(err.message).not.toContain('notes');
    }
  });
});

describe('rewriteAttachmentRefs', () => {
  const refs = (content: string) => AttachmentManager.extractLocalAttachmentRefs(content);

  test('rewrites exactly the references extractLocalAttachmentRefs finds, and nothing else', () => {
    const content = [
      '[{Image src=\'a.png\'}]',
      '[{ATTACH src=\'a.png\' caption=\'a.png\'}]',
      '[{Image caption=\'a.png\' src=\'a.png\' width=\'100\'}]',
      '[{image src=\'a.png\'}]',
      '[{Image src="a.png"}]',
      '[{Image src=\'media://a.png\'}]',
      '[{Image src=\'/a.png\'}]',
      '[{Other src=\'a.png\'}]',
      'a.png and [a.png](a.png) and `a.png`'
    ].join('\n');
    const out = rewriteAttachmentRefs(content, 'a.png', 'b.png', refs(content));
    expect(out).toBe([
      '[{Image src=\'b.png\'}]',
      '[{ATTACH src=\'b.png\' caption=\'a.png\'}]',
      '[{Image caption=\'a.png\' src=\'b.png\' width=\'100\'}]',
      '[{image src=\'b.png\'}]',
      '[{Image src="a.png"}]',
      '[{Image src=\'media://a.png\'}]',
      '[{Image src=\'/a.png\'}]',
      '[{Other src=\'a.png\'}]',
      'a.png and [a.png](a.png) and `a.png`'
    ].join('\n'));
  });

  test('keeps a folder prefix and gives the new base name', () => {
    const content = '[{Image src=\'Some Page/a.png\'}] [{Image src=\'a.png\'}]';
    expect(rewriteAttachmentRefs(content, 'a.png', 'b.png', refs(content))).toBe('[{Image src=\'Some Page/b.png\'}] [{Image src=\'b.png\'}]');
  });

  test('only the references in the given set are rewritten', () => {
    const content = '[{Image src=\'a.png\'}] [{Image src=\'other/a.png\'}]';
    expect(rewriteAttachmentRefs(content, 'a.png', 'b.png', new Set(['other/a.png']))).toBe('[{Image src=\'a.png\'}] [{Image src=\'other/b.png\'}]');
  });

  test('a replacement text with dollar signs is written as it is', () => {
    const content = '[{Image src=\'a.png\'}]';
    expect(rewriteAttachmentRefs(content, 'a.png', 'b$&$1.png', refs(content))).toBe('[{Image src=\'b$&$1.png\'}]');
  });

  test('content with no reference comes back as the same text', () => {
    expect(rewriteAttachmentRefs('plain a.png', 'a.png', 'b.png', new Set())).toBe('plain a.png');
  });
});

describe('renameToken', () => {
  const base = ['att-1', 'a.txt', 'b.txt', '2026-12-28T10:00:00.000Z'] as const;

  test('is the same for the same inputs and a 64-character hex string', () => {
    expect(renameToken(...base)).toBe(renameToken(...base));
    expect(renameToken(...base)).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([[0, 'att-2'], [1, 'x.txt'], [2, 'x.txt'], [3, '2026-12-28T10:00:00.001Z']])('changes when part %i changes', (i, value) => {
    const parts = [...base] as [string, string, string, string];
    parts[i] = value;
    expect(renameToken(...parts)).not.toBe(renameToken(...base));
  });

  test('parts cannot slide into each other: ("ab","c") is not ("a","bc")', () => {
    expect(renameToken('att', 'ab', 'c', 's')).not.toBe(renameToken('att', 'a', 'bc', 's'));
  });
});

describe('rewriteFileNameLinks (#3276)', () => {
  test('renames a bracket link and a labelled one, and keeps the label and attributes', () => {
    expect(rewriteFileNameLinks('[a.png] and [look|a.png] and [look|a.png|class=x]', 'a.png', 'b.png'))
      .toBe('[b.png] and [look|b.png] and [look|b.png|class=x]');
  });

  test('compares in NFC and leaves another file, an escaped link, a plugin, a markdown link, text and code alone', () => {
    const text = '[Café.png] [other.png] [[Café.png]] [{Image src=\'Café.png\'}] [Café.png](x) Café.png `[Café.png]` {{{ [Café.png] }}}';
    expect(rewriteFileNameLinks(text.normalize('NFD'), 'Café.png', 'b.png'))
      .toBe('[b.png] [other.png] [[Café.png]] [{Image src=\'Café.png\'}] [Café.png](x) Café.png `[Café.png]` {{{ [Café.png] }}}'.normalize('NFD'));
  });

  test('a new name holding a replacement pattern is written as it is', () => {
    expect(rewriteFileNameLinks('[a.png]', 'a.png', '$&-b.png')).toBe('[$&-b.png]');
  });
});
