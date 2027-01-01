/**
 * #3318: which pages link to a file, as the person asking may see them.
 *
 * A real AttachmentManager over a real BasicAttachmentProvider in a temp
 * directory; the page door is a fake holding page text in a map. The same
 * lookup feeds the delete warning and, later, the orphan files list (#3319).
 *
 *   - a page counts when it links the file by name, by id or embeds it;
 *   - a page that links it many times is listed once;
 *   - a page the person may not open is counted, never named;
 *   - free text that only mentions the file name is not a link;
 *   - a file nothing links to has no referrers.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { withFilesDoor } from '../../test-support/filesDoor';
import type { ActorContext } from '../../context/ActorContext';

const person = (username: string) =>
  ({ username, isAuthenticated: true, roles: ['editor'], privateStoreHandle: `${username}-sid` }) as unknown as ActorContext;

describe('#3318 pages that link to a file', () => {
  let tmp: string;
  let manager: AttachmentManager;
  let pageText: Map<string, string>;
  let hiddenPages: Set<string>;

  const bytes = (t: string) => Buffer.from(t);
  const upload = async (name: string, text: string) =>
    (await manager.uploadAttachment(bytes(text), { originalName: name, mimeType: 'text/plain', size: bytes(text).length }, person('jim'), { place: { kind: 'public' } })).identifier as string;
  type Lookup = { pages: string[]; hidden: number };
  const referrers = (id: string) =>
    (manager as unknown as { referringPagesOf(id: string, ctx: ActorContext): Promise<Lookup> }).referringPagesOf(id, person('jim'));

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'att-referrers-'));
    await fs.ensureDir(path.join(tmp, 'attachments'));
    await fs.ensureDir(path.join(tmp, 'pages'));
    pageText = new Map();
    hiddenPages = new Set();
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key === 'ngdpbase.attachment.maxsize' ? 10485760 : key === 'ngdpbase.attachment.allowedtypes' ? '' : def),
        getResolvedDataPath: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.provider.basic.storagedir') return path.join(tmp, 'attachments');
          if (key === 'ngdpbase.attachment.metadatafile') return path.join(tmp, 'attachments', 'attachment-metadata.json');
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(tmp, 'pages');
          return def;
        }
      },
      PolicyDecisionPoint: {
        permits: () => Promise.resolve(true),
        holds: () => Promise.resolve(true),
        decide: () => Promise.resolve({ permit: true, applicable: true, reason: 'policy_allow', policyIds: ['p'] })
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('id'), flushAuditQueue: () => Promise.resolve() },
      PageManager: {
        listPagesFor: () => Promise.resolve([...pageText.keys()].filter((n) => !hiddenPages.has(n))),
        filterPagesFor: (_c: unknown, names: string[]) => Promise.resolve(names.filter((n) => pageText.has(n) && !hiddenPages.has(n))),
        getPage: (n: string) => Promise.resolve(pageText.has(n) ? { content: pageText.get(n), metadata: {} } : null),
        getAllPages: () => Promise.resolve([...pageText.keys()]),
        getFormerTitleLinkNames: () => Promise.resolve([]),
        listVaultPages: () => Promise.resolve([])
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    manager = withFilesDoor(new AttachmentManager(engine));
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (manager as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
  });

  afterEach(async () => {
    await fs.remove(tmp);
  });

  test('a page that embeds the file by name is a referrer', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', "Plan [{Image src='notes.txt'}]");
    expect(await referrers(id)).toEqual({ pages: ['Garden'], hidden: 0 });
  });

  test('a page that links the file by its id is a referrer', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', `![x](/attachments/${id})`);
    expect(await referrers(id)).toEqual({ pages: ['Garden'], hidden: 0 });
  });

  test('a page that links the file by an ATTACH directive is a referrer', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Home', "[{ATTACH src='notes.txt'}]");
    expect(await referrers(id)).toEqual({ pages: ['Home'], hidden: 0 });
  });

  test('a page linking the file several ways and several times is listed once', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', `[{Image src='notes.txt'}] [{ATTACH src='notes.txt'}] ![x](/attachments/${id}) ![y](/attachments/${id})`);
    pageText.set('Home', "[{Image src='notes.txt'}]");
    const found = await referrers(id);
    expect([...found.pages].sort()).toEqual(['Garden', 'Home']);
    expect(found.hidden).toBe(0);
  });

  test('#3364 a page that links the file as [name] or [text|name] is a referrer, and one that only has [text](name) is not', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', 'See [notes.txt]');
    pageText.set('Shed', 'See [the notes|notes.txt]');
    pageText.set('Loft', 'See [the notes](notes.txt) and ![a pic](notes.txt)');
    expect(await referrers(id)).toEqual({ pages: ['Garden', 'Shed'], hidden: 0 });
  });

  test('a file nothing links to has no referrers', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', 'No files here');
    expect(await referrers(id)).toEqual({ pages: [], hidden: 0 });
  });

  test('the file name in free text is not a link', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Prose', 'See notes.txt for the plan `notes.txt` [{Image src=\'old-notes.txt\'}]');
    expect(await referrers(id)).toEqual({ pages: [], hidden: 0 });
  });

  test('a page the person may not open is counted from the record and never named', async () => {
    const id = await upload('notes.txt', 'one');
    pageText.set('Garden', "[{Image src='notes.txt'}]");
    pageText.set('Secret Plans', "[{Image src='notes.txt'}]");
    hiddenPages.add('Secret Plans');
    await manager.attachToPage(id, 'Garden', person('jim'));
    await manager.attachToPage(id, 'Secret Plans', person('jim'));
    const found = await referrers(id);
    expect(found).toEqual({ pages: ['Garden'], hidden: 1 });
    expect(JSON.stringify(found)).not.toContain('Secret');
  });

  test('an unknown file id is an error, not an empty list', async () => {
    await expect(referrers('0'.repeat(64))).rejects.toThrow();
  });
});
