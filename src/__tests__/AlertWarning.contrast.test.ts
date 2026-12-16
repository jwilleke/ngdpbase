import * as fs from 'fs';
import * as path from 'path';

/**
 * Warning boxes (#2813): `%%warning ... %%` renders `.alert.alert-warning` and `%%warning ... /%` renders `.warning`.
 * Both read --alert-warning-bg/-border/-text, so every theme that defines the other --alert-* tokens must define
 * these too, in light, explicit dark and system dark, with text at WCAG AA (4.5:1) on the box.
 */
const themesDir = path.resolve(__dirname, '../../themes');
const themes = ['default', 'fairways', 'volcano'];

/** Variables declared in the first block whose opener matches, searching inside `source`. */
function block(source: string, opener: RegExp): Record<string, string> {
  const m = opener.exec(source);
  if (!m) throw new Error(`no block for ${opener}`);
  const start = source.indexOf('{', m.index) + 1;
  const end = source.indexOf('}', start);
  const vars: Record<string, string> = {};
  for (const d of source.slice(start, end).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[d[1]] = d[2].trim();
  return vars;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const MODES: Array<[string, RegExp, boolean]> = [
  ['light', /^:root\s*\{/m, false],
  ['dark', /^\[data-bs-theme="dark"\]\s*\{/m, false],
  ['system dark', /:root:not\(\[data-bs-theme\]\)\s*\{/m, true]
];

describe('warning box colors (#2813)', () => {
  describe.each(themes)('%s theme', (theme) => {
    const css = fs.readFileSync(path.join(themesDir, theme, 'css/variables.css'), 'utf8');

    test.each(MODES)('%s: --alert-warning-text on --alert-warning-bg is at least 4.5:1', (_mode, opener) => {
      const vars = block(css, opener);
      for (const token of ['--alert-warning-bg', '--alert-warning-border', '--alert-warning-text']) {
        expect(vars[token], `${token} is defined`).toMatch(/^#[0-9a-f]{6}$/i);
      }
      expect(ratio(vars['--alert-warning-text'], vars['--alert-warning-bg'])).toBeGreaterThanOrEqual(4.5);
    });
  });

  test('core.css themes .alert-warning from the same tokens as .alert-info', () => {
    const core = fs.readFileSync(path.join(themesDir, 'core.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /^\.alert-warning\s*\{([^}]*)\}/m.exec(core);
    expect(rule, '.alert-warning rule exists').not.toBeNull();
    const body = rule?.[1] ?? '';
    expect(body).toMatch(/background-color:\s*var\(--alert-warning-bg/);
    expect(body).toMatch(/border-color:\s*var\(--alert-warning-border/);
    expect(body).toMatch(/color:\s*var\(--alert-warning-text/);
  });
});
