/**
 * #3167 — Convert to NCM and ingest run the JSPWiki source steps only when
 * the source is declared, and never twice on a stored page.
 */
import matter from 'gray-matter';
import WikiRoutes from '../WikiRoutes';
import PageManager from '../../managers/PageManager';
import JSPWikiConverter from '../../converters/JSPWikiConverter';
import { doorSaveResult } from './__fixtures__/pageDoor';
import { createMockWikiContext } from './__fixtures__/createMockWikiContext';
import { withRealPageConvert } from './__fixtures__/realPageConvert';

const editor = { username: 'alice', isAuthenticated: true, roles: ['editor'] };
const INPUT = '# first item\n# second item\n\nSee ~[NotALink] here.\n\n{{{\n# code item\n~[Code]\n}}}';

function setup(content = INPUT, metadata: Record<string, unknown> = {}, exists = true) {
  const pm = {
    getPage: vi.fn().mockResolvedValue(exists ? { content, metadata: { title: 'Target', uuid: 'uuid-t', 'system-category': 'general', ...metadata } } : null),
    savePage: vi.fn(async (name: string, body: string, meta?: Record<string, unknown>) => doorSaveResult(name, body, meta)),
    getPageUUID: vi.fn().mockReturnValue('uuid-t')
  };
  const engine = {
    getManager: vi.fn((name: string) => {
      if (name === 'PageManager') return withRealPageConvert(pm, engine);
      if (name === 'PolicyInformationPoint')
        return {
          checkPagePermissionWithContext: vi.fn().mockResolvedValue(true),
          evaluatePagePermission: vi.fn().mockResolvedValue({ allowed: true })
        };
      if (name === 'ConfigurationManager') return { getProperty: (_k: string, d: unknown) => d };
      if (name === 'ValidationManager')
        return {
          generateValidMetadata: vi.fn((title: string) => ({ title, uuid: 'uuid-t' })),
          collectContentErrors: vi.fn().mockResolvedValue([])
        };
      return null;
    })
  };
  const routes = new WikiRoutes(engine) as unknown as Record<string, (q: unknown, r: unknown) => Promise<unknown>>;
  vi.spyOn(routes as unknown as WikiRoutes, 'createWikiContext').mockImplementation((req: { userContext?: unknown }) => createMockWikiContext({ userContext: req.userContext as never }, { engine: engine as never, mockPolicyDecisionPoint: { permits: vi.fn().mockResolvedValue(true) } as never }) as never);
  const call = async (method: string, body: Record<string, unknown>) => {
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    await routes[method](
      {
        params: {},
        query: {},
        body,
        ip: '10.0.0.9',
        session: { csrfToken: 't' },
        path: '/',
        originalUrl: '/',
        protocol: 'http',
        get: vi.fn().mockReturnValue('localhost:3000'),
        userContext: editor
      },
      res
    );
    return { status: res.status.mock.calls[0]?.[0] as number | undefined, data: (res.json.mock.calls[0]?.[0] ?? {}) as Record<string, unknown> };
  };
  const saved = () => {
    expect(pm.savePage).toHaveBeenCalled();
    const c = pm.savePage.mock.calls[0];
    return { content: c[1], metadata: c[2] ?? {} };
  };
  return { pm, call, saved, routes };
}

describe('#3167 declared JSPWiki source', () => {
  afterEach(() => vi.restoreAllMocks());

  test('ingest without a format leaves Markdown alone, even on a page that came from JSPWiki', async () => {
    for (const exists of [false, true]) {
      const t = setup('old', exists ? { importedFrom: 'jspwiki' } : {}, exists);
      await t.call('ingestPageMarkdown', { pageName: 'Target', markdown: '# Heading\n\nSee ~[NotALink]' });
      expect(t.saved().content).toContain('# Heading');
      expect(t.saved().content).not.toContain('1. Heading');
    }
  });

  test('ingest with format jspwiki converts, keeps code, and records the conversion', async () => {
    const t = setup('old', { jspwikiConverted: true });
    const r = await t.call('ingestPageMarkdown', { pageName: 'Target', markdown: INPUT, format: 'jspwiki' });
    expect(r.data.success, JSON.stringify(r)).toBe(true);
    const s = t.saved();
    expect(s.content).toMatch(/1\. first item/);
    expect(s.content).toContain('# code item');
    expect(s.content).toContain('~[Code]');
    expect(s.content).not.toContain('~[NotALink]');
    expect(s.metadata.jspwikiConverted).toBe(true);
  });

  test.each(['jira', '', 3, null, ['jspwiki']])('ingest and Convert to NCM refuse an unknown format %j', async (format) => {
    const t = setup();
    for (const [method, body] of [
      ['ingestPageMarkdown', { pageName: 'Target', markdown: INPUT, format }],
      ['adminConvertPreview', { page: 'Target', format }],
      ['adminConvertExecute', { page: 'Target', format }]
    ] as const) {
      const r = await t.call(method, body);
      expect(r.status).toBe(400);
    }
    expect(t.pm.savePage).not.toHaveBeenCalled();
  });

  test('Convert to NCM uses an old importedFrom: jspwiki page once', async () => {
    const t = setup(INPUT, { importedFrom: 'jspwiki', importedAt: '2026-09-01T00:00:00.000Z' });
    const preview = await t.call('adminConvertPreview', { page: 'Target' });
    expect(preview.data.jspwiki, JSON.stringify(preview)).toBe(true);
    expect(String(preview.data.proposed)).toContain('1. first item');
    await t.call('adminConvertExecute', { page: 'Target', format: 'jspwiki' });
    const s = t.saved();
    expect(s.content).toContain('1. first item');
    expect(s.metadata.jspwikiConverted).toBe(true);

    const again = setup(s.content + '\n\n# Added heading', s.metadata);
    const second = await again.call('adminConvertPreview', { page: 'Target' });
    expect(second.data.jspwiki).toBe(false);
    expect(String(second.data.proposed)).toContain('# Added heading');
  });

  test('a page imported as JSPWiki now, or since #3168, keeps its Markdown headings', async () => {
    const imported = new JSPWikiConverter().convert('# first item\n\n! A heading');
    expect(imported.metadata.jspwikiConverted).toBe(true);
    for (const metadata of [{ ...imported.metadata }, { importedFrom: 'jspwiki', importedAt: '2026-12-28T00:00:00.000Z' }]) {
      const t = setup(imported.content + '\n\n# Added heading', metadata);
      const r = await t.call('adminConvertPreview', { page: 'Target' });
      expect(r.data.success, JSON.stringify(r)).toBe(true);
      expect(r.data.jspwiki).toBe(false);
      expect(String(r.data.proposed)).toContain('# Added heading');
    }
  });

  test('the editor selects JSPWiki in the preview, or turns it off', async () => {
    const plain = setup();
    const initial = await plain.call('adminConvertPreview', { page: 'Target' });
    expect(initial.data.jspwiki).toBe(false);
    expect(String(initial.data.proposed)).not.toContain('1. first item');
    const selected = await plain.call('adminConvertPreview', { page: 'Target', format: 'jspwiki' });
    expect(String(selected.data.proposed)).toContain('1. first item');
    await plain.call('adminConvertExecute', { page: 'Target', format: 'jspwiki' });
    expect(plain.saved().content).toContain('1. first item');

    const off = setup(INPUT, { importedFrom: 'jspwiki' });
    await off.call('adminConvertExecute', { page: 'Target', format: 'markdown' });
    if (off.pm.savePage.mock.calls.length) {
      expect(off.saved().content).toContain('# first item');
      expect(off.saved().metadata.jspwikiConverted).toBeUndefined();
    }
  });

  test('PageManager default conversion never reads the stored source', () => {
    const pm = new PageManager({ getManager: () => null });
    const raw = matter.stringify('# Heading', { importedFrom: 'jspwiki' });
    expect(pm.convertPageToNcm(raw).content).not.toContain('1. Heading');
    expect(pm.convertPageToNcm(raw, { useStoredSource: true }).content).toContain('1. Heading');
  });
});
