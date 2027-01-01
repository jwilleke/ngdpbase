/**
 * #3319: the files nothing links to, as the person asking may see them.
 *
 * A real AttachmentManager over a real BasicAttachmentProvider in a temp
 * directory; the page door is a fake holding page text in a map. The list reuses
 * the link rules of the #3318 lookup (`referringPagesOf`):
 *
 *   - a file no page links is listed; one linked by name, by id URL or as an embedded image is not;
 *   - a file that only mentions itself is still listed;
 *   - the list follows the page text: add a link and the file leaves, remove it and it returns;
 *   - a file whose only linkers are pages the person may not open is not listed, and they are not named;
 *   - a file the person may not read is not listed, and `canDelete` is the delete rule's own answer;
 *   - one of the person's own vault files is listed, linked by a page of that vault or not.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { withFilesDoor } from '../../test-support/filesDoor';
import { storeMetaPath, formatPrivatePageName } from '../../utils/privateStorePath';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { clearUnlockedPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';

const person = (username: string) =>
  ({ username, isAuthenticated: true, roles: ['editor'], privateStoreHandle: `${username}-sid` }) as unknown as ActorContext;
const DIARY = formatPrivatePageName('jim', 'default', 'Diary');

describe('#3319 orphan files', () => {
  let tmp: string;
  let manager: AttachmentManager;
  let pageText: Map<string, string>;
  let hiddenPages: Set<string>;
  let unreadable: Set<string>;
  let undeletable: Set<string>;
  let vaultPages: string[];
  let unreadablePages: Set<string>;
  let formerTitles: string[];

  const bytes = (t: string) => Buffer.from(t);
  const upload = async (name: string, text: string) =>
    (await manager.uploadAttachment(bytes(text), { originalName: name, mimeType: 'text/plain', size: bytes(text).length }, person('jim'), { place: { kind: 'public' } })).identifier as string;
  const orphans = async () => (await manager.orphanFilesFor(person('jim'))).map((f) => f.name).sort();

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'att-orphans-'));
    await fs.ensureDir(path.join(tmp, 'attachments'));
    await fs.ensureDir(path.join(tmp, 'pages'));
    await fs.ensureDir(path.dirname(storeMetaPath(path.join(tmp, 'pages'), 'jim', 'default')));
    await fs.writeJson(storeMetaPath(path.join(tmp, 'pages'), 'jim', 'default'), { kind: 'default', encrypt: false, created: '2026-09-30T00:00:00.000Z' });
    pageText = new Map();
    hiddenPages = new Set();
    unreadable = new Set();
    undeletable = new Set();
    vaultPages = [];
    unreadablePages = new Set();
    formerTitles = [];
    clearUnlockedPrivateStores();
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
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      AuditManager: { logAuditEvent: () => Promise.resolve('id'), flushAuditQueue: () => Promise.resolve() },
      PageManager: {
        listPagesFor: () => Promise.resolve([...pageText.keys()].filter((n) => !hiddenPages.has(n) && !vaultPages.includes(n))),
        filterPagesFor: (_c: unknown, names: string[]) => Promise.resolve(names.filter((n) => pageText.has(n) && !hiddenPages.has(n))),
        // Like the real one, a name in another case finds the page; a page the person may not read answers null.
        getPage: (n: string) => {
          if (unreadablePages.has(n)) return Promise.resolve(null);
          const found = pageText.has(n) ? n : [...pageText.keys()].find((k) => k.toLowerCase() === n.toLowerCase());
          return Promise.resolve(found === undefined ? null : { content: pageText.get(found), metadata: {} });
        },
        // What the renderer reads to decide whether a page holds a name: every page, readable or not, and the former titles.
        getAllPages: () => Promise.resolve([...pageText.keys(), ...unreadablePages]),
        getFormerTitleLinkNames: () => Promise.resolve(formerTitles),
        listVaultPages: () => Promise.resolve(vaultPages.map((name) => ({ name })))
      }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    manager = withFilesDoor(new AttachmentManager(engine));
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (manager as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    // The read and delete rules are their own tests; here a file is readable or deletable unless the test says not.
    vi.spyOn(manager, 'mayReadAttachment').mockImplementation(((id: string) => Promise.resolve(!unreadable.has(id))));
    vi.spyOn(manager, 'mayDeleteAttachment').mockImplementation((_c: ActorContext, id: string) => Promise.resolve(!undeletable.has(id)));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.remove(tmp);
  });

  test('a file nothing links to is listed with its link and whether it can be deleted', async () => {
    const id = await upload('lonely.txt', 'one');
    expect(await manager.orphanFilesFor(person('jim'))).toEqual([{ id, name: 'lonely.txt', url: `/attachments/${id}`, canDelete: true }]);
  });

  test('a file that cannot be deleted by this person is listed with canDelete false', async () => {
    const id = await upload('lonely.txt', 'one');
    undeletable.add(id);
    expect((await manager.orphanFilesFor(person('jim')))[0]).toMatchObject({ id, canDelete: false });
  });

  test('a file linked by name is not listed, and a page that only names it in prose does not link it', async () => {
    await upload('named.txt', 'one');
    await upload('prose.txt', 'two');
    pageText.set('Garden', "Plan [{ATTACH src='named.txt'}] and see prose.txt for more");
    expect(await orphans()).toEqual(['prose.txt']);
  });

  test('a file linked by its URL is not listed', async () => {
    const id = await upload('byurl.txt', 'one');
    await upload('other.txt', 'two');
    pageText.set('Garden', `[the file](/attachments/${id})`);
    expect(await orphans()).toEqual(['other.txt']);
  });

  test('an embedded image is not listed', async () => {
    const id = await upload('photo.txt', 'one');
    await upload('other.txt', 'two');
    pageText.set('Garden', `![photo](/attachments/${id})`);
    pageText.set('Home', "[{Image src='other.txt'}]");
    expect(await orphans()).toEqual([]);
  });

  test('#3364 a file linked as [name] or [text|name] is not listed, and a name that links nothing real is, a markdown link included', async () => {
    await upload('bare.txt', 'one');
    await upload('pipe.txt', 'two');
    await upload('md.txt', 'five');
    await upload('prose.txt', 'three');
    await upload('coded.txt', 'four');
    pageText.set('Garden', 'See [bare.txt] and [the file|pipe.txt] and [the file](md.txt) and ![a pic](md.txt) and prose.txt and `[coded.txt]` and [missing.txt] and [v1.2]');
    expect(await orphans()).toEqual(['coded.txt', 'md.txt', 'prose.txt']);
  });

  test('#3364 a page named like the file wins over the file, so [name] is not a file link', async () => {
    await upload('shadow.txt', 'one');
    pageText.set('shadow.txt', 'a page');
    pageText.set('Garden', 'See [shadow.txt]');
    expect(await orphans()).toEqual(['shadow.txt']);
  });

  test('#3364 a page whose name differs only in case does not hide the file: the renderer lets a page win on the exact name only', async () => {
    await upload('Notes.txt', 'one');
    pageText.set('notes.txt', 'a page');
    pageText.set('Garden', 'See [Notes.txt]');
    expect(await orphans()).toEqual([]);
  });

  test('#3364 a former page title is matched trimmed and in lower case, as in the renderer', async () => {
    await upload('Old.txt', 'one');
    formerTitles = ['  OLD.txt '];
    pageText.set('Garden', 'See [Old.txt]');
    expect(await orphans()).toEqual(['Old.txt']);
  });

  test('#3364 a former page title wins over the file, as in the renderer', async () => {
    await upload('Old.txt', 'one');
    formerTitles = ['old.txt'];
    pageText.set('Garden', 'See [Old.txt]');
    expect(await orphans()).toEqual(['Old.txt']);
  });

  test('#3364 a page of that exact name the person may not read still wins over the file, as in the renderer', async () => {
    await upload('secret.txt', 'one');
    unreadablePages.add('secret.txt');
    pageText.set('Garden', 'See [secret.txt]');
    expect(await orphans()).toEqual(['secret.txt']);
  });

  test('#3421 a name written decomposed (NFD) in a page still links the file stored with the composed (NFC) name', async () => {
    await upload('caf\u00e9.txt', 'one');
    pageText.set('Garden', 'See [cafe\u0301.txt]');
    expect(await orphans()).toEqual([]);
  });

  test('a file whose own text links itself is still an orphan', async () => {
    // The markup is in the file's own bytes; no page holds it.
    await upload('selfref.txt', "[{Image src='selfref.txt'}]");
    pageText.set('Garden', 'no links here');
    expect(await orphans()).toEqual(['selfref.txt']);
  });

  test('linking an orphan file removes it from the list, and removing the last link brings it back', async () => {
    await upload('moving.txt', 'one');
    expect(await orphans()).toEqual(['moving.txt']);
    pageText.set('Garden', "[{Image src='moving.txt'}]");
    expect(await orphans()).toEqual([]);
    pageText.set('Garden', 'The picture was removed.');
    expect(await orphans()).toEqual(['moving.txt']);
  });

  test('a file whose only linker is a page this person may not open is not listed and the page is not named', async () => {
    const id = await upload('secret.txt', 'one');
    await upload('free.txt', 'two');
    pageText.set('Secret Plans', "[{Image src='secret.txt'}]");
    hiddenPages.add('Secret Plans');
    await manager.attachToPage(id, 'Secret Plans', person('jim'));
    const found = await manager.orphanFilesFor(person('jim'));
    expect(found.map((f) => f.name)).toEqual(['free.txt']);
    expect(JSON.stringify(found)).not.toContain('Secret');
  });

  test('a file this person may not read is not listed', async () => {
    const id = await upload('private.txt', 'one');
    await upload('open.txt', 'two');
    unreadable.add(id);
    expect(await orphans()).toEqual(['open.txt']);
  });

  test('nothing is deleted by listing', async () => {
    const id = await upload('keep.txt', 'one');
    await manager.orphanFilesFor(person('jim'));
    expect(await manager.attachmentExists(id)).toBe(true);
  });

  test('a file in the person\'s own vault is listed when no page links it, and not when a page of the vault does', async () => {
    vaultPages = [DIARY];
    pageText.set(DIARY, '');
    const upl = (name: string) => manager.uploadAttachment(bytes(name), { originalName: name, mimeType: 'text/plain', size: name.length }, person('jim'), { place: { kind: 'vault', owner: 'jim', vault: 'default' }, description: 'x' });
    await upl('vault-linked.txt');
    await upl('vault-loose.txt');
    pageText.set(DIARY, "[{Image src='vault-linked.txt'}]");
    expect(await orphans()).toEqual(['vault-loose.txt']);
  });

  describe('#3364 page names are read once per call, not once per name link', () => {
    const spyOnPageLookups = () => {
      const pages = (manager as unknown as { engine: { getManager(n: string): Record<string, () => Promise<string[]>> } }).engine.getManager('PageManager');
      return { all: vi.spyOn(pages, 'getAllPages'), former: vi.spyOn(pages, 'getFormerTitleLinkNames') };
    };

    test('the orphan list reads all page names and former titles once for many files linked by name', async () => {
      const names = ['a.txt', 'b.txt', 'c.txt', 'd.txt'];
      for (const n of names) await upload(n, n);
      pageText.set('Garden', names.map((n) => `[${n}]`).join(' '));
      pageText.set('Shed', names.map((n) => `[the file|${n}]`).join(' '));
      const lookups = spyOnPageLookups();
      expect(await orphans()).toEqual([]);
      expect(lookups.all).toHaveBeenCalledTimes(1);
      expect(lookups.former).toHaveBeenCalledTimes(1);
    });

    test('the referring pages of one file read them once however many pages link it by name', async () => {
      const id = await upload('a.txt', 'a');
      for (const page of ['One', 'Two', 'Three']) pageText.set(page, '[a.txt]');
      const lookups = spyOnPageLookups();
      const found = await (manager as unknown as { referringPagesOf(i: string, c: ActorContext): Promise<{ pages: string[] }> }).referringPagesOf(id, person('jim'));
      expect(found.pages.sort()).toEqual(['One', 'Three', 'Two']);
      expect(lookups.all).toHaveBeenCalledTimes(1);
      expect(lookups.former).toHaveBeenCalledTimes(1);
    });
  });
});

describe('#3421 name-link extraction cost', () => {
  const timed = (text: string) => {
    const start = performance.now();
    AttachmentManager.extractNameLinkRefs(text);
    return performance.now() - start;
  };

  test.each([
    ['unclosed [', '['.repeat(100000)],
    ['unclosed [{', '[{'.repeat(50000)],
    ['unclosed [x](', '[x]('.repeat(25000)],
    ['unclosed {{{', '{{{'.repeat(33333)]
  ])('a crafted 100 KB page (%s) is read in under 5000 ms', (_label, text) => {
    expect(timed(text)).toBeLessThan(5000);
  });

  test('a 1 MB page of unclosed [{ is read in under 2000 ms', () => {
    expect(timed('[{'.repeat(500000))).toBeLessThan(2000);
  });

  test('a link with a 255 character target and a plugin body of a few thousand characters still extract', () => {
    const long = `${'a'.repeat(251)}.txt`;
    const body = `[{Image src='x.png' caption='${'c'.repeat(3000)}'}]`;
    const refs = AttachmentManager.extractNameLinkRefs(`${body} [see](${long}) [${long}] [short.txt]`);
    expect([...refs].sort()).toEqual([long, 'short.txt'].sort());
  });
});

describe('#3425 label of any length still counts as a file link', () => {
  const label = 'l'.repeat(300);

  test.each([
    ['a bracket link with a pipe label', `[${label}|hidden.txt]`],
    ['a plain bracket link', '[hidden.txt]'],
    ['a short pipe link', '[text|hidden.txt]']
  ])('%s gives hidden.txt', (_name, text) => {
    expect([...AttachmentManager.extractNameLinkRefs(text)]).toEqual(['hidden.txt']);
  });

  test('a 300 character label and an unclosed-opener page are still read in under 5000 ms', () => {
    const start = performance.now();
    AttachmentManager.extractNameLinkRefs(`[${label}|hidden.txt] ${'['.repeat(50000)} ${'[x]('.repeat(10000)}`);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});

describe('#3364 the link syntax is the renderer\'s', () => {
  const refs = (text: string) => [...AttachmentManager.extractNameLinkRefs(text)];

  test.each([
    ['a media:// target', '[a.txt|media://a.txt]'],
    ['an http target', '[a.txt|http://example.com/a.txt]'],
    ['an https bracket link', '[https://example.com/a.txt]'],
    ['an absolute path', '[the file|/files/a.txt]'],
    ['a target that is only a fragment', '[the file|#a.txt]'],
    ['a plugin call', "[{Image src='a.txt'}] [{ATTACH src='a.txt'}]"],
    ['a nowiki block', '{{{ [a.txt] }}}'],
    ['a code fence', '```\n[a.txt]\n```'],
    ['a code span', 'see `[a.txt]`'],
    ['a markdown link, which the renderer leaves as a relative link', '[the file](a.txt)'],
    ['a markdown image', '![a pic](a.txt)']
  ])('%s is not a link to a.txt', (_name, text) => {
    expect(refs(text)).toEqual([]);
  });

  test.each([
    ['an escaped literal [[name]]', '[[a.txt]]'],
    ['an escaped bracket \\[name]', 'see \\[a.txt] here'],
    ['a pipe with no opening bracket', 'x |a.txt] y'],
    ['a link whose first field is the file and second a page', '[a.txt|label]']
  ])('%s is not a link to a.txt', (_name, text) => {
    expect(refs(text)).toEqual([]);
  });

  test.each([
    ['a label, the file and attributes', '[the file|a.txt|class=\'x\']'],
    ['an even run of backslashes before the bracket', 'see \\\\[a.txt]'],
    ['a fragment on a bracket link', '[a.txt#top]'],
    ['a fragment on a label and file link', '[the file|a.txt#top]']
  ])('%s gives a.txt', (_name, text) => {
    expect(refs(text)).toEqual(['a.txt']);
  });
});
