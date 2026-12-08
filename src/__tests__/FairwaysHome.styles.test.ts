import * as fs from 'fs';
import * as path from 'path';

/** Fairways Home styles (#2569): the contrast table in docs/design/fairways-home-design.md, computed from variables.css. */
const themeDir = path.resolve(__dirname, '../../themes/fairways');
const variablesCss = fs.readFileSync(path.join(themeDir, 'css/variables.css'), 'utf8');
const homePath = path.join(themeDir, 'css/home.css');

function block(css: string, opener: RegExp): Record<string, string> {
  const m = opener.exec(css);
  if (!m) throw new Error(`no block for ${opener}`);
  const start = css.indexOf('{', m.index) + 1;
  const end = css.indexOf('}', start);
  const vars: Record<string, string> = {};
  for (const d of css.slice(start, end).matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) vars[d[1]] = d[2].trim();
  return vars;
}

const light = block(variablesCss, /^:root\s*\{/m);
const dark = block(variablesCss, /^\[data-bs-theme="dark"\]\s*\{/m);

function resolve(vars: Record<string, string>, token: string): string {
  let v = vars[token];
  while (v?.startsWith('var(')) v = vars[v.slice(4, -1).trim()];
  if (!/^#[0-9a-f]{6}$/i.test(v ?? '')) throw new Error(`${token} is not a hex color: ${v}`);
  return v;
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE = '#ffffff';

/** Dark mode swaps one token: the green edge is 2.3:1 on the dark card, so home.css uses the link color there. */
const DARK_FOREGROUND: Record<string, string> = { '--button-primary-bg': '--bs-link-color' };

/** [pair, foreground token or '#ffffff', background token, design-table ratio (light), needs] */
const PAIRS: Array<[string, string, string, number, number]> = [
  ['Body text on white panel', '--bs-body-color', '--card-bg', 15.32, 4.5],
  ['Body text on page paper', '--bs-body-color', '--bs-body-bg', 14.2, 4.5],
  ['Headings on white panel', '--bs-heading-color', '--card-bg', 16.17, 4.5],
  ['Source line, posted date', '--bs-tertiary-color', '--card-bg', 8.0, 4.5],
  ['Links, board buttons', '--bs-link-color', '--card-bg', 8.27, 4.5],
  ['White on green (primary button, date tiles)', WHITE, '--bs-primary', 6.79, 4.5],
  ['Discussion list text', '--occupant-text', '--occupant-bg', 13.66, 4.5],
  ['Occupants label', '--occupant-label', '--occupant-bg', 7.73, 4.5],
  ['Feed-down line', '--alert-info-text', '--alert-info-bg', 10.08, 4.5],
  ['Panel edge on paper', '--card-outline', '--bs-body-bg', 4.61, 3],
  ['Board button edge', '--button-primary-bg', '--card-bg', 6.79, 3],
  ['Discussion list edge', '--occupant-border', '--occupant-bg', 7.73, 3],
  ['Feed-down line edge', '--border-color-strong', '--alert-info-bg', 4.2, 3]
];

describe('Fairways Home contrast, from variables.css', () => {
  test.each(PAIRS)('%s (light) matches the design table', (_name, fg, bg, expected, needs) => {
    const r = ratio(fg === WHITE ? WHITE : resolve(light, fg), resolve(light, bg));
    expect(Math.abs(r - expected)).toBeLessThan(0.01);
    expect(r).toBeGreaterThanOrEqual(needs);
  });

  test.each(PAIRS)('%s (dark) still meets the minimum', (_name, fg, bg, _expected, needs) => {
    expect(ratio(fg === WHITE ? WHITE : resolve(dark, DARK_FOREGROUND[fg] ?? fg), resolve(dark, bg))).toBeGreaterThanOrEqual(needs);
  });
});

describe('Fairways Home stylesheet', () => {
  const css = (): string => fs.readFileSync(homePath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

  test('home.css exists and theme.json loads it', () => {
    expect(fs.existsSync(homePath)).toBe(true);
    const theme = JSON.parse(fs.readFileSync(path.join(themeDir, 'theme.json'), 'utf8')) as { stylesheets: string[] };
    expect(theme.stylesheets).toContain('home.css');
  });

  test('every selector in it targets only .fw-home-* elements', () => {
    const selectors: string[] = [];
    for (const m of css().matchAll(/([^{};]+)\{/g)) {
      const prelude = m[1].trim();
      if (prelude.startsWith('@')) continue;
      selectors.push(...prelude.split(',').map((s) => s.trim()));
    }
    expect(selectors.length).toBeGreaterThan(0);
    const context = /^(\[data-bs-theme="dark"\]|:root:not\(\[data-bs-theme\]\))$/;
    const outside = selectors.filter((s) => {
      const compounds = s.split(/\s*[\s>+~]\s*/);
      const last = compounds.pop() ?? '';
      return !/^\.fw-home-[\w-]+/.test(last) || compounds.some((c) => !/^\.fw-home-[\w-]+/.test(c) && !context.test(c));
    });
    expect(outside).toEqual([]);
  });

  test('colors come from theme tokens, except white on green', () => {
    const literals = [...css().matchAll(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)].map((m) => m[0].toLowerCase());
    expect(literals.filter((l) => l !== '#ffffff')).toEqual([]);
  });

  /** [classes, attributes and pseudo-classes; element names]: enough for the plain selectors in these two files. */
  const specificity = (selector: string): [number, number] => [(selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g) ?? []).length, (selector.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length];
  const outranks = (a: [number, number], b: [number, number]): boolean => (a[0] !== b[0] ? a[0] > b[0] : a[1] > b[1]);

  /** Each selector, with its declarations, of every rule in `source`, @media blocks included. */
  const rules = (source: string): Array<[string, string]> => [...source.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((m) => m[1].split(',').map((s): [string, string] => [s.trim(), m[2]]));

  test("the primary button's white label outranks fairways.css's page-link color, at rest and on hover (#2570)", () => {
    const themeLinks = rules(fs.readFileSync(path.join(themeDir, 'css/fairways.css'), 'utf8')).filter(([s, d]) => /^\.markdown-body a(:hover)?$/.test(s) && /(^|[;\s])color\s*:/.test(d));
    const white = rules(fs.readFileSync(homePath, 'utf8')).filter(([s, d]) => s.includes('.fw-home-button-primary') && /(^|[;\s])color\s*:\s*#ffffff/i.test(d));
    for (const hover of [false, true]) {
      const link = themeLinks.filter(([s]) => s.includes(':hover') === hover).map(([s]) => specificity(s));
      const label = white.filter(([s]) => s.includes(':hover') === hover).map(([s]) => specificity(s));
      expect(link.length, `fairways.css page-link rule, hover ${hover}`).toBeGreaterThan(0);
      expect(
        label.some((l) => link.every((k) => outranks(l, k))),
        `a white-label rule outranks .markdown-body a${hover ? ':hover' : ''}`
      ).toBe(true);
    }
  });

  test("a primary button link in a page (Post a notice) keeps Bootstrap's label color over fairways.css's page-link color (#2570)", () => {
    const theme = rules(fs.readFileSync(path.join(themeDir, 'css/fairways.css'), 'utf8'));
    for (const [hover, token] of [
      [false, '--bs-btn-color'],
      [true, '--bs-btn-hover-color']
    ] as const) {
      const link = theme.filter(([s, d]) => /^\.markdown-body a(:hover)?$/.test(s) && s.includes(':hover') === hover && /(^|[;\s])color\s*:/.test(d)).map(([s]) => specificity(s));
      const label = theme.filter(([s, d]) => /a\.btn-primary/.test(s) && s.includes(':hover') === hover && new RegExp(`(^|[;\\s])color\\s*:\\s*var\\(${token}\\)`).test(d)).map(([s]) => specificity(s));
      expect(link.length, `fairways.css page-link rule, hover ${hover}`).toBeGreaterThan(0);
      expect(
        label.some((l) => link.every((k) => outranks(l, k))),
        `a rule giving a.btn-primary var(${token}) outranks .markdown-body a${hover ? ':hover' : ''}`
      ).toBe(true);
    }
  });

  test("primary button labels are not underlined by fairways.css's page-link rule (#2570)", () => {
    const themeLinks = rules(fs.readFileSync(path.join(themeDir, 'css/fairways.css'), 'utf8')).filter(([s, d]) => /^\.markdown-body a$/.test(s) && /text-decoration\s*:\s*underline/.test(d));
    expect(themeLinks.length, 'fairways.css page-link rule underlines').toBeGreaterThan(0);
    const link = themeLinks.map(([s]) => specificity(s));
    const none = (source: string, pattern: RegExp): Array<[number, number]> =>
      rules(fs.readFileSync(source, 'utf8'))
        .filter(([s, d]) => pattern.test(s) && /(^|[;\s])text-decoration\s*:\s*none/.test(d))
        .map(([s]) => specificity(s));
    const theme = path.join(themeDir, 'css/fairways.css');
    const homeNone = none(homePath, /^\.fw-home-button\.fw-home-button-primary$/);
    const pageNone = none(theme, /^\.markdown-body a\.btn-primary$/);
    expect(
      homeNone.some((l) => link.every((k) => outranks(l, k))),
      'a text-decoration: none rule on the Home primary button outranks .markdown-body a'
    ).toBe(true);
    expect(
      pageNone.some((l) => link.every((k) => outranks(l, k))),
      'a text-decoration: none rule on .markdown-body a.btn-primary outranks .markdown-body a'
    ).toBe(true);
  });

  test('photos sit three to a row, one to a row below 768px, each filling its cell (#2570)', () => {
    const all = rules(fs.readFileSync(homePath, 'utf8'));
    const narrow = /@media \(max-width: 767\.98px\) \{([\s\S]*?)\n\}/.exec(css());
    expect(narrow).not.toBeNull();
    const below = rules(narrow?.[1] ?? '');
    expect(all.find(([s]) => s === '.fw-home-photos')?.[1]).toMatch(/grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
    expect(below.find(([s]) => s === '.fw-home-photos')?.[1]).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    const fill = all.find(([s, d]) => s.endsWith('.fw-home-photo') && /width:\s*100%/.test(d));
    expect(fill, 'a rule sets the photos to width: 100%').toBeDefined();
    expect(outranks(specificity(fill?.[0] ?? ''), specificity('.markdown-body img')), "it outranks fairways.css's .markdown-body img").toBe(true);
  });
});
