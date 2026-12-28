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

import logger from '../../../../utils/logger';

interface Rec { id: string; filename: string; place: { kind: string } }

function makeEngine(pages: string[], former: string[], files: Rec[], config: Record<string, unknown> = {}) {
  const fileManager = {
    list: vi.fn(async (_ctx: unknown, filter: { place?: { kind: string } } = {}) =>
      files.filter((f) => !filter.place || f.place.kind === filter.place.kind))
  };
  const managers: Record<string, unknown> = {
    PageManager: { getAllPages: vi.fn().mockResolvedValue(pages), getFormerTitleLinkNames: vi.fn().mockResolvedValue(former) },
    ConfigurationManager: { getProperty: vi.fn((k: string, dv: unknown) => (k in config ? config[k] : dv)) },
    FileManager: fileManager
  };
  return { engine: { getManager: vi.fn((n: string) => managers[n] ?? null) }, fileManager };
}

const REPORT: Rec = { id: 'abc123', filename: 'Annual Report.pdf', place: { kind: 'public' } };

async function init(pages: string[], former: string[], files: Rec[], config: Record<string, unknown> = {}) {
  const { engine, fileManager } = makeEngine(pages, former, files, config);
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
      expect(html).toContain('File not found: x.pdf.');
      expect(html).not.toContain('/edit/x.pdf');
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
      expect(doc.toHTML()).toContain('<span class="error file-not-found">File not found: Tax.pdf. Use the name of an uploaded file.</span>');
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
      expect(b.outerHTML).toBe('<span class="error file-not-found" data-jspwiki-id="1">File not found: x.pdf. Use the name of an uploaded file.</span>');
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
  describe('a file that is not found (#1854, third step)', () => {
    const ACCEPTS = { 'ngdpbase.attachment.allowedtypes': 'image/*,text/*,application/pdf' };
    const MARKER = (name: string) => `<span class="error file-not-found">File not found: ${name}. Use the name of an uploaded file.</span>`;
    const node = async (handler: DOMLinkHandler, target: string) =>
      (await handler.createNodeFromExtract({ type: 'link', target, id: 0 }, { pageName: 'Home' }, new WikiDocument(''))).outerHTML;

    test('[Missing.pdf] shows the not-found marker, never a Create page link', async () => {
      const { handler } = await init(['Home'], [], [REPORT], ACCEPTS);
      const doc = new DOMParser().parse('[Missing.pdf]', {});
      await handler.processLinks(doc, { pageName: 'Home' });
      expect(doc.toHTML()).toContain(MARKER('Missing.pdf'));
      expect(doc.toHTML()).not.toContain('/edit/');
      const html = await node(handler, 'Missing.pdf');
      expect(html).toContain('File not found: Missing.pdf.');
      expect(html).not.toContain('Create page');
    });

    test('the extension matches in any case: [Scan.PDF]', async () => {
      const { handler } = await init(['Home'], [], [], ACCEPTS);
      expect(await node(handler, 'Scan.PDF')).toContain('File not found: Scan.PDF.');
    });

    test('a name whose ending is no type the site accepts stays a red page link', async () => {
      const { handler } = await init(['Home'], [], [], ACCEPTS);
      for (const name of ['v1.2', 'Setup.zip', 'Mr. Smith']) {
        const html = await node(handler, name);
        expect(html).toContain('redlink');
        expect(html).not.toContain('file-not-found');
      }
    });

    test('the type list is the site\'s: a .zip is a file once the site accepts zips', async () => {
      const { handler } = await init(['Home'], [], [], { 'ngdpbase.attachment.allowedtypes': 'application/zip' });
      expect(await node(handler, 'Setup.zip')).toContain('File not found: Setup.zip.');
      expect(await node(handler, 'Photo.jpg')).toContain('redlink');
    });

    test('a vault file reads as not found for its member, the same as a name with no file', async () => {
      const secret: Rec = { id: 'v1', filename: 'Tax.pdf', place: { kind: 'vault' } };
      const { handler } = await init([], [], [secret], ACCEPTS);
      const member = await handler.createNodeFromExtract({ type: 'link', target: 'Tax.pdf', id: 0 },
        { pageName: 'Home', userContext: { username: 'alice', isAuthenticated: true, roles: [] } }, new WikiDocument(''));
      const absent = await node(handler, 'Tax.pdf');
      expect(member.outerHTML).toBe(absent);
    });

    test('a failed file read leaves the link as the page parser drew it, not the marker', async () => {
      const { engine, fileManager } = makeEngine(['Home'], [], [], ACCEPTS);
      fileManager.list.mockRejectedValue(new Error('disk unavailable'));
      const handler = new DOMLinkHandler(engine);
      await handler.initialize();
      vi.mocked(logger.warn).mockClear();
      const html = await node(handler, 'Annual Report.pdf');
      expect(html).toContain('redlink');
      expect(html).not.toContain('file-not-found');
      expect(logger.warn).toHaveBeenCalledWith('File names not resolved: disk unavailable');
    });

    test('the marker text is escaped', async () => {
      const { handler } = await init([], [], [], ACCEPTS);
      expect(await node(handler, '<b>x.pdf')).toContain('File not found: &lt;b&gt;x.pdf.');
    });

    test('logs a link by file name, linked and not found', async () => {
      const { handler } = await init([], [], [REPORT], ACCEPTS);
      vi.mocked(logger.debug).mockClear();
      await node(handler, 'Annual Report.pdf');
      await node(handler, 'Missing.pdf');
      expect(logger.debug).toHaveBeenCalledWith('🔗 link by file name: linked');
      expect(logger.debug).toHaveBeenCalledWith('🔗 link by file name: not found');
    });
  });
});
