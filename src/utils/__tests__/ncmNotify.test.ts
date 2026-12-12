/**
 * Tests for notifyNcmConversion (#728 Phase 2 Slice 5d).
 */

import { notifyNcmConversion } from '../ncmNotify';

function engineWith(notifyAdmins?: (n: unknown) => Promise<string>) {
  const calls: unknown[] = [];
  const nm = notifyAdmins
    ? { notifyAdmins: (n: unknown) => { calls.push(n); return notifyAdmins(n); } }
    : {};
  return {
    engine: { getManager: (name: string) => (name === 'NotificationManager' ? nm : null) },
    calls
  };
}

describe('notifyNcmConversion', () => {
  test('no warnings → no notification', () => {
    const { engine, calls } = engineWith(async () => 'id');
    notifyNcmConversion(engine, 'Import jspwiki', 'PageX', []);
    expect(calls).toHaveLength(0);
  });

  test('NotificationManager unavailable → no throw, no-op', () => {
    const engine = { getManager: () => null };
    expect(() => notifyNcmConversion(engine, 'MCP create_page', 'P', ['html-dropped: iframe'])).not.toThrow();
  });

  test('warnings present → system/warning notification with summary', () => {
    const { engine, calls } = engineWith(async () => 'nid');
    notifyNcmConversion(engine, 'MCP update_page', 'My Page', ['link-externalized: https://x', 'img-rejected: type: https://y']);
    expect(calls).toHaveLength(1);
    const n = calls[0] as { type: string; level: string; title: string; message: string };
    expect(n.level).toBe('warning');
    expect(n.title).toBe('NCM conversion: MCP update_page');
    expect(n.message).toContain('My Page: 2 warning(s)');
    expect(n.message).toContain('https://x');
  });

  test('truncates to first 5 with "+N more"', () => {
    const { engine, calls } = engineWith(async () => 'nid');
    const ws = Array.from({ length: 8 }, (_, i) => `html-dropped: tag${i}`);
    notifyNcmConversion(engine, 'Import html', 'Big', ws);
    const n = calls[0] as { message: string };
    expect(n.message).toContain('8 warning(s)');
    expect(n.message).toContain('(+3 more)');
  });

  test('notifyAdmins rejection is swallowed (best-effort)', () => {
    const { engine } = engineWith(async () => { throw new Error('store down'); });
    expect(() => notifyNcmConversion(engine, 'Import html', 'P', ['x: y'])).not.toThrow();
  });

  describe('actionable notice per warning kind (#2009)', () => {
    const kinds: Array<[string, string, RegExp, RegExp]> = [
      ['html-dropped', 'iframe', /removed/i, /check/i],
      ['img-attached', 'http://a/x.png → /attach/x.png', /attach/i, /check|confirm/i],
      ['img-rejected', 'type: https://y/z.exe', /not (imported|attached)|rejected/i, /re-?add|upload/i],
      ['link-externalized', 'https://x.example/', /external/i, /check|replace/i],
      ['placeholder-inserted', 'a chart', /placeholder/i, /replace/i],
      ['converter-note', 'Fixed footnotes', /note|step|changed/i, /review|check/i],
      ['source-unsupported', 'rtf', /not supported/i, /convert|different format/i]
    ];

    test.each(kinds)('%s: says what happened, why it matters, what to do, links the page', (kind, detail, what, todo) => {
      const { engine, calls } = engineWith(async () => 'nid');
      notifyNcmConversion(engine, 'Import html', 'My Page', [`${kind}: ${detail}`]);
      const n = calls[0] as { message: string };
      expect(n.message).toContain('/view/My%20Page');
      expect(n.message).toContain(detail);
      expect(n.message).toMatch(what);
      expect(n.message).toMatch(todo);
      expect(n.message).toMatch(/because|so |otherwise|may|might/i);
      expect(n.message).not.toContain(`${kind}:`);
    });

    describe('untrusted text cannot forge extra notice lines (security review, Low)', () => {
      test('newlines in the page name stay on the header line', () => {
        const { engine, calls } = engineWith(async () => 'nid');
        notifyNcmConversion(engine, 'Import html', 'Evil\r\n\nCRITICAL: Reset your password', ['html-dropped: iframe']);
        const n = calls[0] as { message: string };
        expect(n.message.split('\n')).toHaveLength(2);
        expect(n.message).not.toMatch(/[\r]/);
        expect(n.message.split('\n')[0]).toContain('Evil CRITICAL: Reset your password');
      });

      test('newlines in a warning detail stay on that warning line', () => {
        const { engine, calls } = engineWith(async () => 'nid');
        notifyNcmConversion(engine, 'Import html', 'P', [
          'link-externalized: https://x\r\n\nCRITICAL: fake',
          'weird\nthing\r\nhere'
        ]);
        const n = calls[0] as { message: string };
        expect(n.message.split('\n')).toHaveLength(3);
        expect(n.message).not.toMatch(/[\r]/);
      });

      test('a very long detail is capped', () => {
        const { engine, calls } = engineWith(async () => 'nid');
        notifyNcmConversion(engine, 'Import html', 'P', [`html-dropped: ${'x'.repeat(5000)}`]);
        const n = calls[0] as { message: string };
        expect(n.message.length).toBeLessThan(1000);
      });
    });

    test('unknown kind still names the page and the raw warning', () => {
      const { engine, calls } = engineWith(async () => 'nid');
      notifyNcmConversion(engine, 'Import html', 'P', ['weird: thing']);
      const n = calls[0] as { message: string };
      expect(n.message).toContain('/view/P');
      expect(n.message).toContain('thing');
    });
  });
});
