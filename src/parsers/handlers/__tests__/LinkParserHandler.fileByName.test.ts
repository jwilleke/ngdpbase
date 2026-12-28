/**
 * #1854 first step: a bracket link names a file the way it names a page.
 * The lookup runs through FileManager with the reader's context, once per
 * render for every name, and the render depends on the file topic so a
 * cached page picks up an upload or a delete.
 *
 * Names compare after Unicode NFC normalisation, case kept: `Résumé.pdf`
 * typed (NFC) finds a file stored under its macOS NFD spelling.
 *
 * @jest-environment node
 */
import LinkParserHandler from '../LinkParserHandler';
import CacheDependencies, { FILE_DATA_TOPIC } from '../../../cache/CacheDependencies';

vi.mock('fs-extra', () => ({
  default: { pathExists: vi.fn().mockResolvedValue(false), readJson: vi.fn().mockResolvedValue({}) },
  pathExists: vi.fn().mockResolvedValue(false),
  readJson: vi.fn().mockResolvedValue({})
}));

interface Rec { id: string; filename: string; place: { kind: string; owner?: string; vault?: string } }

function makeEngine(pages: string[], files: () => Rec[], config: Record<string, unknown> = {}) {
  const fileManager = {
    list: vi.fn(async (_ctx: unknown, filter: { place?: { kind: string } } = {}) =>
      files().filter((f) => !filter.place || f.place.kind === filter.place.kind)),
    findByName: vi.fn(async () => [])
  };
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: vi.fn().mockResolvedValue(pages) },
    ConfigurationManager: { getProperty: vi.fn((k: string, dv: unknown) => (k in config ? config[k] : dv)) },
    FileManager: fileManager
  };
  return { engine: { getManager: vi.fn((n: string) => managers[n] ?? null) }, fileManager };
}

async function setup(pages: string[], files: () => Rec[], config: Record<string, unknown> = {}) {
  const handler = new LinkParserHandler();
  const { engine, fileManager } = makeEngine(pages, files, config);
  await (handler as unknown as { onInitialize: (c: unknown) => Promise<void> }).onInitialize({ engine });
  return { handler, fileManager };
}

function ctxFor(user: string | null, deps: unknown = null) {
  return {
    wikiContext: { pageName: 'Home', userContext: user ? { username: user, isAuthenticated: true, roles: [] } : null },
    pageContext: { userContext: user ? { username: user, isAuthenticated: true, roles: [] } : null },
    cacheDependencies: deps
  } as never;
}

describe('LinkParserHandler: a link names a file (#1854)', () => {
  const report: Rec = { id: 'abc123', filename: 'Annual Report.pdf', place: { kind: 'public' } };

  test('[Annual Report.pdf] links to the file, not to a new page', async () => {
    const { handler } = await setup(['Home'], () => [report]);
    const html = await handler.process('See [Annual Report.pdf].', ctxFor(null));
    expect(html).toContain('href="/attachments/abc123"');
    expect(html).not.toContain('/edit/');
  });

  test('an NFD-stored name matches the NFC name typed', async () => {
    const nfd: Rec = { id: 'r1', filename: 'Résumé.pdf'.normalize('NFD'), place: { kind: 'public' } };
    const { handler } = await setup([], () => [nfd]);
    const html = await handler.process('[Résumé.pdf]'.normalize('NFC'), ctxFor(null));
    expect(html).toContain('href="/attachments/r1"');
  });

  test('a public page never resolves to a vault file, even for the vault owner', async () => {
    const secret: Rec = { id: 'v1', filename: 'Tax.pdf', place: { kind: 'vault', owner: 'alice', vault: 'alice' } };
    const { handler } = await setup([], () => [secret]);
    const html = await handler.process('[Tax.pdf]', ctxFor('alice'));
    expect(html).not.toContain('/attachments/v1');
  });

  test('every name on the page is looked up in one pass, never once per name', async () => {
    const { handler, fileManager } = await setup([], () => [report]);
    await handler.process('[a.pdf] [b.pdf] [c.pdf] [Annual Report.pdf]', ctxFor(null));
    expect(fileManager.list).toHaveBeenCalledTimes(1);
    expect(fileManager.findByName).not.toHaveBeenCalled();
  });

  test('the render depends on the file topic; a later upload shows after the topic moves', async () => {
    let stored: Rec[] = [];
    const versions: Record<string, number> = {};
    const deps = () => new CacheDependencies(async (t) => String(versions[t] ?? 0));
    const { handler } = await setup([], () => stored);
    const d1 = deps();
    const first = await handler.process('[Annual Report.pdf]', ctxFor(null, d1));
    expect(first).not.toContain('/attachments/abc123');
    expect(Object.keys(await d1.resolved())).toContain(FILE_DATA_TOPIC);
    stored = [report];
    const second = await handler.process('[Annual Report.pdf]', ctxFor(null, deps()));
    expect(second).toContain('href="/attachments/abc123"');
  });
  describe('a page wins only on an exact tie (#1854, second step)', () => {
    test('[Annual Report] stays the page when Annual Report.pdf is a file', async () => {
      const { handler } = await setup(['Annual Report'], () => [report]);
      const html = await handler.process('[Annual Report]', ctxFor(null));
      expect(html).toContain('href="/view/Annual%20Report"');
      expect(html).not.toContain('/attachments/abc123');
    });

    test('a page and a file of the identical name give the page', async () => {
      const { handler } = await setup(['Annual Report.pdf'], () => [report]);
      const html = await handler.process('[Annual Report.pdf]', ctxFor(null));
      expect(html).toContain('href="/view/Annual%20Report.pdf"');
      expect(html).not.toContain('/attachments/abc123');
    });

    test('a page that matches only loosely (another case) loses to the file of the exact name', async () => {
      const { handler } = await setup(['annual report.pdf'], () => [report]);
      const html = await handler.process('[Annual Report.pdf]', ctxFor(null));
      expect(html).toContain('href="/attachments/abc123"');
    });
  });
  describe('a file that is not found (#1854, third step)', () => {
    const ACCEPTS = { 'ngdpbase.attachment.allowedtypes': 'image/*,text/*,application/pdf' };

    test('[Missing.pdf] shows the not-found marker, never a Create page link', async () => {
      const { handler } = await setup(['Home'], () => [report], ACCEPTS);
      const html = await handler.process('[Missing.pdf]', ctxFor(null));
      expect(html).toBe('<span class="error file-not-found">File not found: Missing.pdf. Use the name of an uploaded file.</span>');
    });

    test('the extension matches in any case: [Scan.PDF]', async () => {
      const { handler } = await setup([], () => [], ACCEPTS);
      expect(await handler.process('[Scan.PDF]', ctxFor(null))).toContain('File not found: Scan.PDF.');
    });

    test('a name whose ending is no type the site accepts stays a red page link', async () => {
      const { handler } = await setup([], () => [], ACCEPTS);
      const html = await handler.process('[v1.2] [Setup.zip]', ctxFor(null));
      expect(html).toContain('href="/edit/v1.2"');
      expect(html).toContain('href="/edit/Setup.zip"');
      expect(html).not.toContain('file-not-found');
    });

    test('a vault file reads as not found for its owner', async () => {
      const secret: Rec = { id: 'v1', filename: 'Tax.pdf', place: { kind: 'vault', owner: 'alice', vault: 'alice' } };
      const { handler } = await setup([], () => [secret], ACCEPTS);
      expect(await handler.process('[Tax.pdf]', ctxFor('alice'))).toContain('File not found: Tax.pdf.');
    });

    test('a failed file read leaves the link as the page parser drew it, not the marker', async () => {
      const { handler } = await setup([], () => { throw new Error('disk unavailable'); }, ACCEPTS);
      const html = await handler.process('[Annual Report.pdf]', ctxFor(null));
      expect(html).toContain('href="/edit/Annual%20Report.pdf"');
      expect(html).not.toContain('file-not-found');
    });
  });
});
