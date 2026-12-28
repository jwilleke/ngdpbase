/**
 * #3231: DOMLinkHandler links a public file by name. The page render reaches it
 * through `createNodeFromExtract` (covered end to end in
 * MarkupParser.fileByName.test.ts); `processLinks` is the other entry point.
 * Both resolve the names once per render, a page or former title of the same
 * name wins, and the lookup is made only for a link no page answers.
 */
import DOMLinkHandler from '../DOMLinkHandler';
import { DOMParser } from '../../DOMParser';
import WikiDocument from '../../WikiDocument';
import CacheDependencies, { ATTACHMENT_DATA_TOPIC, FILE_DATA_TOPIC } from '../../../../cache/CacheDependencies';

vi.mock('../../../../utils/logger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

interface Rec { id: string; filename: string; place: { kind: string } }

function makeEngine(pages: string[], former: string[], files: Rec[]) {
  const fileManager = {
    list: vi.fn(async (_ctx: unknown, filter: { place?: { kind: string } } = {}) =>
      files.filter((f) => !filter.place || f.place.kind === filter.place.kind))
  };
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: vi.fn().mockResolvedValue(pages), getFormerTitleLinkNames: vi.fn().mockResolvedValue(former) },
    ConfigurationManager: { getProperty: vi.fn((_k: string, dv: unknown) => dv) },
    FileManager: fileManager
  };
  return { engine: { getManager: vi.fn((n: string) => managers[n] ?? null) }, fileManager };
}

const REPORT: Rec = { id: 'abc123', filename: 'Annual Report.pdf', place: { kind: 'public' } };

async function init(pages: string[], former: string[], files: Rec[]) {
  const { engine, fileManager } = makeEngine(pages, former, files);
  const handler = new DOMLinkHandler(engine);
  await handler.initialize();
  return { handler, fileManager };
}

describe('DOMLinkHandler links a file by name (#3231)', () => {
  describe('processLinks', () => {
    test('links a file by name, and asks for the files once for every link of the render', async () => {
      const { handler, fileManager } = await init(['Home'], [], [REPORT]);
      const doc = new DOMParser().parse('[Annual Report.pdf] [x.pdf] [y.pdf] [the report|Annual Report.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      const html = doc.toHTML();
      expect(html.match(/href="\/attachments\/abc123"/g)).toHaveLength(2);
      expect(html).toContain('href="/edit/x.pdf"');
      expect(fileManager.list).toHaveBeenCalledTimes(1);
    });

    test('a former page title of the same name wins and asks for no file', async () => {
      const { handler, fileManager } = await init(['Home'], ['annual report.pdf'], [REPORT]);
      const doc = new DOMParser().parse('[Annual Report.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      expect(doc.toHTML()).toContain('href="/view/Annual%20Report.pdf"');
      expect(fileManager.list).not.toHaveBeenCalled();
    });

    test('a page of the same name wins and asks for no file', async () => {
      const { handler, fileManager } = await init(['Home', 'Annual Report.pdf'], [], [REPORT]);
      const doc = new DOMParser().parse('[Annual Report.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      expect(doc.toHTML()).toContain('href="/view/Annual%20Report.pdf"');
      expect(fileManager.list).not.toHaveBeenCalled();
    });

    test('a link with no extension asks for no file', async () => {
      const { handler, fileManager } = await init(['Home'], [], [REPORT]);
      const doc = new DOMParser().parse('[Nowhere]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      expect(fileManager.list).not.toHaveBeenCalled();
    });

    test('an NFD-stored name matches the NFC name typed', async () => {
      const nfd: Rec = { id: 'r1', filename: 'Résumé.pdf'.normalize('NFD'), place: { kind: 'public' } };
      const { handler } = await init([], [], [nfd]);
      const doc = new DOMParser().parse('[Résumé.pdf]'.normalize('NFC'), {});
      await handler.processLinks(doc, { pageName: 'Home' });
      expect(doc.toHTML()).toContain('href="/attachments/r1"');
    });

    test('a vault file never resolves by name', async () => {
      const secret: Rec = { id: 'v1', filename: 'Tax.pdf', place: { kind: 'vault' } };
      const { handler } = await init([], [], [secret]);
      const doc = new DOMParser().parse('[Tax.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home', userContext: { username: 'alice', isAuthenticated: true, roles: [] } });
      expect(doc.toHTML()).not.toContain('/attachments/v1');
      expect(doc.toHTML()).toContain('redlink');
    });
  });

  describe('createNodeFromExtract', () => {
    test('links a file by name, and asks for the files once for the render', async () => {
      const { handler, fileManager } = await init(['Home'], [], [REPORT]);
      const wikiDocument = new WikiDocument('');
      const context = { pageName: 'Home' };
      const make = (target: string, id: number) => handler.createNodeFromExtract({ type: 'link', target, id }, context, wikiDocument);
      const a = await make('Annual Report.pdf', 0);
      const b = await make('x.pdf', 1);
      const c = await make('the report|Annual Report.pdf', 2);
      expect(a.getAttribute('href')).toBe('/attachments/abc123');
      expect(b.getAttribute('href')).toBe('/edit/x.pdf');
      expect(c.getAttribute('href')).toBe('/attachments/abc123');
      expect(fileManager.list).toHaveBeenCalledTimes(1);
    });

    test('a former page title of the same name wins and asks for no file', async () => {
      const { handler, fileManager } = await init(['Home'], ['annual report.pdf'], [REPORT]);
      const node = await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report.pdf', id: 0 }, { pageName: 'Home' }, new WikiDocument(''));
      expect(node.getAttribute('href')).toBe('/view/Annual%20Report.pdf');
      expect(fileManager.list).not.toHaveBeenCalled();
    });

    test('a private [store/Title] link asks for no file', async () => {
      const { handler, fileManager } = await init(['Home'], [], [{ id: 'f1', filename: 'Diary.txt', place: { kind: 'public' } }]);
      const node = await handler.createNodeFromExtract(
        { type: 'link', target: 'vault/Diary.txt', id: 0 },
        { pageName: 'vaults/jim/default/Notes', pageOwner: 'jim' },
        new WikiDocument('')
      );
      expect(node.getAttribute('class')).toContain('private-link');
      expect(fileManager.list).not.toHaveBeenCalled();
    });

    test('the render depends on the file and attachment topics', async () => {
      const { handler } = await init(['Home'], [], [REPORT]);
      const deps = new CacheDependencies(async () => '0');
      await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report.pdf', id: 0 }, { pageName: 'Home', cacheDependencies: deps }, new WikiDocument(''));
      expect(Object.keys(await deps.resolved())).toEqual(expect.arrayContaining([FILE_DATA_TOPIC, ATTACHMENT_DATA_TOPIC]));
    });

    test('a render with no file link does not depend on the file topics', async () => {
      const { handler } = await init(['Home'], [], [REPORT]);
      const deps = new CacheDependencies(async () => '0');
      await handler.createNodeFromExtract({ type: 'link', target: 'Home', id: 0 }, { pageName: 'Home', cacheDependencies: deps }, new WikiDocument(''));
      expect(Object.keys(await deps.resolved())).not.toContain(FILE_DATA_TOPIC);
    });
  });
  describe('a page wins only on an exact tie (#1854, second step)', () => {
    const PAGE_TOO: Rec = { id: 'p1', filename: 'Annual Report', place: { kind: 'public' } };

    test('[Annual Report] stays the page when Annual Report.pdf is a file', async () => {
      const { handler } = await init(['Annual Report'], [], [REPORT]);
      const doc = new DOMParser().parse('[Annual Report]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      const node = await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report', id: 0 }, { pageName: 'Home' }, new WikiDocument(''));
      expect(doc.toHTML()).toContain('href="/view/Annual%20Report"');
      expect(node.getAttribute('href')).toBe('/view/Annual%20Report');
    });

    test('a page and a file of the identical name give the page', async () => {
      const { handler } = await init(['Annual Report.pdf'], [], [REPORT, PAGE_TOO]);
      const node = await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report.pdf', id: 0 }, { pageName: 'Home' }, new WikiDocument(''));
      expect(node.getAttribute('href')).toBe('/view/Annual%20Report.pdf');
    });

    test('a page that matches only loosely (another case) loses to the file of the exact name', async () => {
      const { handler } = await init(['annual report.pdf'], [], [REPORT]);
      const doc = new DOMParser().parse('[Annual Report.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      const node = await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report.pdf', id: 0 }, { pageName: 'Home' }, new WikiDocument(''));
      expect(doc.toHTML()).toContain('href="/attachments/abc123"');
      expect(node.getAttribute('href')).toBe('/attachments/abc123');
    });

    test('a loosely matching page still wins when no file has the exact name', async () => {
      const { handler } = await init(['annual report.pdf'], [], []);
      const node = await handler.createNodeFromExtract({ type: 'link', target: 'Annual Report.pdf', id: 0 }, { pageName: 'Home' }, new WikiDocument(''));
      expect(node.getAttribute('href')).toBe('/view/annual%20report.pdf');
    });
  });
});
