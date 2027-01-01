/**
 * #2558 (slice 1 of #2536): rename a local file in place and fix the pages
 * that name it.
 *
 * A real AttachmentManager over a real BasicAttachmentProvider in a temp
 * directory, so the file's name, stamp and mentions are the real ones. The
 * page door is a fake that keeps page text in a map and records each save.
 *
 * What these pin, one per way it could go wrong:
 *   - the uploader (no asset-delete) renames; each page naming the file gets a
 *     new version through the page door, in the person's own context;
 *   - a person with neither right is refused and nothing at all changes;
 *   - names held by another file (any case), a changed extension, a quote or
 *     a slash are refused with a reason that says what to do;
 *   - only real references are rewritten, never free text; a page the person
 *     may not change is skipped with its reason; mentions[] tells the truth;
 *   - the audit record comes first and gates the swap; a failed swap leaves the
 *     name as it was and is recorded as a failure;
 *   - the review token binds file, both names and the file's stamp, and two
 *     applies at once cannot both swap;
 *   - a file in an encrypted vault is recorded by id only, and neither name
 *     reaches a log line or an error message.
 */

vi.unmock('../../providers/BasicAttachmentProvider');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager, { AttachmentRenameError } from '../AttachmentManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import logger from '../../utils/logger';
import { withFilesDoor } from '../../test-support/filesDoor';
import { fakeIdentityManager } from '../../test-support/identities';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { storeMetaPath } from '../../utils/privateStorePath';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import type { ActorContext } from '../../context/ActorContext';

const JIM = 'urn:uuid:11111111-1111-4111-8111-111111111111';
const BOB = 'urn:uuid:22222222-2222-4222-8222-222222222222';
const STORE = 'vault';

const person = (username: string, extra: Record<string, unknown> = {}) =>
  ({ username, isAuthenticated: true, roles: ['editor'], privateStoreHandle: `${username}-sid`, ...extra }) as unknown as ActorContext;

const bytes = (text: string) => Buffer.from(text);
const info = (name: string, b: Buffer) => ({ originalName: name, mimeType: 'text/plain', size: b.length });

interface Recorded { eventType: string; user: string; result: string; metadata: Record<string, unknown> }
interface PageRule { hidden?: boolean; readonly?: boolean; refuse?: boolean }

describe('#2558 rename a local file and fix the pages that name it', () => {
  let tmp: string;
  let manager: AttachmentManager;
  let provider: BasicAttachmentProvider;
  let sink: Recorded[];
  let order: string[];
  let assetDelete: 'permit' | 'silent';
  let auditFails: boolean;
  let pageText: Map<string, string>;
  let rules: Record<string, PageRule>;
  let saves: Array<{ name: string; body: string; ctx: ActorContext }>;
  let vaultPages: string[];

  const pageManager = () => ({
    listPagesFor: (_c: unknown) => Promise.resolve([...pageText.keys()].filter((n) => !rules[n]?.hidden)),
    filterPagesFor: (_c: unknown, names: string[], action: string) =>
      Promise.resolve(names.filter((n) => pageText.has(n) && !rules[n]?.hidden && !(action === 'edit' && rules[n]?.readonly))),
    getPage: (n: string) => Promise.resolve(pageText.has(n) ? { content: pageText.get(n), metadata: { lastModified: 't0' } } : null),
    listVaultPages: () => Promise.resolve(vaultPages.map((name) => ({ name, title: name, uuid: name }))),
    savePage: (name: string, body: string, _meta: unknown, ctx: ActorContext) => {
      if (rules[name]?.refuse) throw Object.assign(new Error('You may not edit this page'), { name: 'PageWriteRefusedError' });
      order.push('page');
      pageText.set(name, body);
      saves.push({ name, body, ctx });
      return Promise.resolve({ content: body, name });
    }
  });

  function makeEngine(root: string) {
    const decisionFor = () => assetDelete === 'permit'
      ? { permit: true, applicable: true, reason: 'policy_allow', policyIds: ['p'] }
      : { permit: false, applicable: false, reason: 'No matching policy', policyIds: [] };
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => (key === 'ngdpbase.attachment.maxsize' ? 10485760 : key === 'ngdpbase.attachment.allowedtypes' ? '' : def),
        getResolvedDataPath: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.provider.basic.storagedir') return path.join(root, 'attachments');
          if (key === 'ngdpbase.attachment.metadatafile') return path.join(root, 'attachments', 'attachment-metadata.json');
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(root, 'pages');
          return def;
        }
      },
      PolicyDecisionPoint: {
        permits: (_c: unknown, p: string) => Promise.resolve(p === 'asset-delete' ? decisionFor().permit : true),
        holds: () => Promise.resolve(true),
        decide: (_c: unknown, req: { action: string }) => Promise.resolve(req.action === 'asset-delete' ? decisionFor() : { permit: true, applicable: true, reason: 'policy_allow', policyIds: ['p'] })
      },
      PolicyInformationPoint: { canAccessPrivateContainer: (s: ActorContext, owner: string) => mayActInPrivateContainer(s, owner) },
      IdentityManager: fakeIdentityManager({ jim: JIM, bob: BOB, molly: 'urn:uuid:33333333-3333-4333-8333-333333333333' }),
      AuditManager: {
        logAuditEvent: (e: Recorded) => {
          if (auditFails) return Promise.reject(new Error('audit disk full'));
          order.push(`audit:${String((e.metadata as { phase?: string }).phase ?? 'start')}`);
          sink.push(e);
          return Promise.resolve('id');
        },
        flushAuditQueue: () => Promise.resolve()
      },
      PageManager: pageManager()
    };
    return { getManager: (name: string) => managers[name] ?? null } as never;
  }

  /** An upload is recorded too; each test is about what the rename records, so the upload's record is dropped. */
  const upload = async (name: string, text: string, ctx = person('jim')) => {
    const id = (await manager.uploadAttachment(bytes(text), info(name, bytes(text)), ctx, { place: { kind: 'public' } })).identifier as string;
    sink.length = 0;
    order.length = 0;
    return id;
  };
  const nameOf = async (id: string) => (await provider.getAttachmentMetadata(id))?.filename;
  const mentionsOf = async (id: string) => ((await provider.getAttachmentMetadata(id))?.mentions ?? []).map((m) => m.name).sort();
  const logged = () => JSON.stringify(['info', 'warn', 'error', 'debug'].flatMap((l) => (logger as unknown as Record<string, { mock: { calls: unknown[] } }>)[l].mock.calls));

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'att-rename-'));
    await fs.ensureDir(path.join(tmp, 'attachments'));
    await fs.ensureDir(path.join(tmp, 'pages'));
    clearUnlockedPrivateStores();
    sink = []; order = []; saves = []; rules = {}; vaultPages = [];
    assetDelete = 'silent'; auditFails = false;
    pageText = new Map();
    const engine = makeEngine(tmp);
    manager = withFilesDoor(new AttachmentManager(engine));
    provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (manager as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    for (const call of ['info', 'warn', 'error', 'debug'] as const) (logger[call] as unknown as { mockClear: () => void }).mockClear();
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  test('the setup holds a real file the uploader is recorded against', async () => {
    const id = await upload('notes.txt', 'one');
    expect(await nameOf(id)).toBe('notes.txt');
    expect(await manager.mayEditAttachment(person('jim'), id)).toBe(true);
  });

  describe('the uploader renames, and three pages follow', () => {
    test('the id and the stored file stay, the name changes, each page is saved as the person with only the reference changed', async () => {
      const id = await upload('notes.txt', 'one');
      for (const p of ['A', 'B', 'C']) pageText.set(p, 'Intro [{Image src=\'notes.txt\'}] and [{ATTACH src=\'notes.txt\'}] end');
      const jim = person('jim');
      const review = await manager.reviewRename(id, 'minutes.txt', jim);
      expect([...review.pages].sort()).toEqual(['A', 'B', 'C']);
      const done = await manager.renameAttachment(id, 'minutes.txt', review.token, jim);
      expect(await nameOf(id)).toBe('minutes.txt');
      expect(saves.map((s) => s.name).sort()).toEqual(['A', 'B', 'C']);
      expect(saves.every((s) => s.ctx === jim)).toBe(true);
      expect(saves[0].body).toBe('Intro [{Image src=\'minutes.txt\'}] and [{ATTACH src=\'minutes.txt\'}] end');
      expect(done.pages).toEqual(expect.arrayContaining([{ name: 'A', result: 'updated' }, { name: 'B', result: 'updated' }, { name: 'C', result: 'updated' }]));
      expect(await manager.getAttachmentMetadata(id)).toMatchObject({ id, filename: 'minutes.txt' });
    });

    test('a reference with a folder prefix keeps the prefix and gets the new base name', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'Some Page/notes.txt\'}]');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(pageText.get('A')).toBe('[{Image src=\'Some Page/minutes.txt\'}]');
    });

    test('only real references change: the old name in free text, in a code span and in another file\'s name is left alone', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', 'See notes.txt for the plan. `notes.txt` [{Image src=\'notes.txt\'}] [{Image src=\'old-notes.txt\'}] [link](notes.txt)');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(pageText.get('A')).toBe('See notes.txt for the plan. `notes.txt` [{Image src=\'minutes.txt\'}] [{Image src=\'old-notes.txt\'}] [link](notes.txt)');
    });

    test('#3364 a page that links the file only as [name] or [text|name] is not in the plan, saved or reported as updated', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Names', 'See [notes.txt] and [the notes|notes.txt]');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      expect(review.pages).toEqual([]);
      const done = await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(saves).toEqual([]);
      expect(done.pages).toEqual([]);
    });

    test('a page that only has the old name in free text is not touched or saved', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Prose', 'Just words about notes.txt here');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      expect(review.pages).toEqual([]);
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(saves).toEqual([]);
    });

  });

  describe('pages the person cannot change', () => {
    test('one the person may open but not change is skipped with its reason, the rest are rewritten', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Mine', '[{Image src=\'notes.txt\'}]');
      pageText.set('Locked', '[{Image src=\'notes.txt\'}]');
      rules.Locked = { readonly: true };
      const jim = person('jim');
      const review = await manager.reviewRename(id, 'minutes.txt', jim);
      expect(review.pages).toEqual(['Mine']);
      expect(review.notChangeable).toEqual([{ name: 'Locked', reason: expect.stringMatching(/may not change/i) }]);
      const done = await manager.renameAttachment(id, 'minutes.txt', review.token, jim);
      expect(pageText.get('Locked')).toBe('[{Image src=\'notes.txt\'}]');
      expect(done.pages).toEqual(expect.arrayContaining([
        { name: 'Mine', result: 'updated' },
        { name: 'Locked', result: 'skipped', reason: expect.stringMatching(/may not change/i) }
      ]));
    });

    test('a save the page door refuses is a skip with that reason, not a failed rename', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Refused', '[{Image src=\'notes.txt\'}]');
      rules.Refused = { refuse: true };
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      const done = await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(await nameOf(id)).toBe('minutes.txt');
      expect(done.pages).toEqual([{ name: 'Refused', result: 'skipped', reason: expect.stringMatching(/may not edit/i) }]);
    });

    test('a page the person may not open is counted and never named', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Secret Plans', '[{Image src=\'notes.txt\'}]');
      rules['Secret Plans'] = { hidden: true };
      await manager.attachToPage(id, 'Secret Plans', person('jim'));
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      expect(review.hidden).toBe(1);
      expect(JSON.stringify(review)).not.toContain('Secret Plans');
      const done = await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(done.hidden).toBe(1);
      expect(JSON.stringify(done)).not.toContain('Secret Plans');
      expect(pageText.get('Secret Plans')).toBe('[{Image src=\'notes.txt\'}]');
    });
  });

  describe('mentions[] reflects the pages actually changed', () => {
    test('updated pages are listed, a skipped page that now points at nothing is not, an id-linked page stays', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('Updated', '[{Image src=\'notes.txt\'}]');
      pageText.set('Skipped', '[{Image src=\'notes.txt\'}]');
      pageText.set('ByLink', `![x](/attachments/${id})`);
      rules.Skipped = { readonly: true };
      for (const p of ['Updated', 'Skipped', 'ByLink']) await manager.attachToPage(id, p, person('jim'));
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(await mentionsOf(id)).toEqual(['ByLink', 'Updated']);
    });
  });

  describe('who may rename', () => {
    test('a person with neither right is refused with a 403-class error and nothing changes', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      const bob = person('bob');
      expect(await manager.mayEditAttachment(bob, id)).toBe(false);
      await expect(manager.reviewRename(id, 'minutes.txt', bob)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(manager.renameAttachment(id, 'minutes.txt', 'whatever', bob)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await nameOf(id)).toBe('notes.txt');
      expect(saves).toEqual([]);
      expect(sink).toEqual([]);
    });

    test('a holder of asset-delete who did not upload the file may rename it', async () => {
      const id = await upload('notes.txt', 'one');
      assetDelete = 'permit';
      expect(await manager.mayEditAttachment(person('bob'), id)).toBe(true);
    });

    test('an anonymous request is refused', async () => {
      const id = await upload('notes.txt', 'one');
      expect(await manager.mayEditAttachment({ username: 'anonymous', isAuthenticated: false, roles: ['anonymous'] }, id)).toBe(false);
    });
  });

  describe('names that are refused, each with what to do next', () => {
    const refusal = async (id: string, name: string, code: string) => {
      const err = await manager.reviewRename(id, name, person('jim')).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(AttachmentRenameError);
      expect(err).toMatchObject({ code });
      expect((err as Error).message.length).toBeGreaterThan(20);
      expect(await nameOf(id)).toBe('notes.txt');
    };

    test('a name another file holds, naming that file', async () => {
      const id = await upload('notes.txt', 'one');
      await upload('taken.txt', 'two');
      await refusal(id, 'taken.txt', 'NAME_TAKEN');
      const err = await manager.reviewRename(id, 'taken.txt', person('jim')).catch((e: unknown) => e as Error);
      expect((err as Error).message).toContain('taken.txt');
    });

    test('a name another file holds in another case, so Photo and photo never make an ambiguous reference', async () => {
      const id = await upload('Photo.txt', 'one');
      // Seeded in the store: a second upload of the name is refused at put (#3246).
      await provider.storeAttachment(bytes('two'), info('photo.txt', bytes('two')), {}, { username: 'jim' });
      const err = await manager.reviewRename(id, 'PHOTO.txt', person('jim')).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'NAME_TAKEN' });
      const err2 = await manager.reviewRename(id, 'photo.TXT', person('jim')).catch((e: unknown) => e);
      expect(err2).toMatchObject({ code: 'NAME_TAKEN' });
    });

    test('a changed extension', async () => {
      const id = await upload('notes.txt', 'one');
      await refusal(id, 'notes.md', 'EXTENSION');
      await refusal(id, 'notes', 'EXTENSION');
    });

    test('the extension may change case', async () => {
      const id = await upload('notes.txt', 'one');
      await expect(manager.reviewRename(id, 'minutes.TXT', person('jim'))).resolves.toMatchObject({ to: 'minutes.TXT' });
    });

    test.each([["it's.txt"], ['say "hi".txt'], ['a/b.txt'], ['a\\b.txt'], ['.txt'], ['   .txt'], ['line\nbreak.txt']])('%j', async (name) => {
      const id = await upload('notes.txt', 'one');
      await refusal(id, name, 'BAD_NAME');
    });

    test('a name equal to the current one is nothing to change', async () => {
      const id = await upload('notes.txt', 'one');
      await refusal(id, 'notes.txt', 'UNCHANGED');
    });

    test('the name is trimmed before it is checked and stored', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, '  minutes.txt  ', person('jim'));
      expect(review.to).toBe('minutes.txt');
    });

    test('a file that does not exist is not found to a holder of asset-delete, and forbidden to everyone else, so an id probe learns nothing', async () => {
      await expect(manager.reviewRename('nope', 'a.txt', person('jim'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
      assetDelete = 'permit';
      await expect(manager.reviewRename('nope', 'a.txt', person('jim'))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('the audit record comes first and gates the swap', () => {
    test('written before the name changes and before any page is saved, naming old and new name and who', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      const swap = vi.spyOn(provider, 'updateAttachmentMetadata');
      swap.mockImplementation(async (...args) => { order.push('swap'); return BasicAttachmentProvider.prototype.updateAttachmentMetadata.apply(provider, args); });
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(order.indexOf('audit:start')).toBeGreaterThanOrEqual(0);
      expect(order.indexOf('audit:start')).toBeLessThan(order.indexOf('swap'));
      expect(order.indexOf('swap')).toBeLessThan(order.indexOf('page'));
      expect(sink[0]).toMatchObject({ eventType: 'asset-rename', user: 'jim', metadata: { attachmentId: id, filename: 'minutes.txt', previousName: 'notes.txt' } });
    });

    test('when the record cannot be written nothing changes: not the name, not a page', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      auditFails = true;
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).rejects.toThrow();
      expect(await nameOf(id)).toBe('notes.txt');
      expect(saves).toEqual([]);
    });

    test('a swap that fails after the record leaves the name as it was, saves no page, and records the failure', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      vi.spyOn(provider, 'updateAttachmentMetadata').mockRejectedValue(new Error('disk full'));
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).rejects.toThrow(/not renamed/i);
      expect(await nameOf(id)).toBe('notes.txt');
      expect(saves).toEqual([]);
      expect(sink.map((e) => [e.eventType, e.result])).toEqual([['asset-rename', 'success'], ['asset-rename', 'failure']]);
      expect(sink[1].metadata).toMatchObject({ attachmentId: id, phase: 'outcome', outcome: 'failed' });
    });

    test('a swap the provider reports as not done is a failure too, not a silent success', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      vi.spyOn(provider, 'updateAttachmentMetadata').mockResolvedValue(false);
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).rejects.toThrow(/not renamed/i);
      expect(sink[1]).toMatchObject({ result: 'failure' });
    });

    test('after the pages, a second record says how many changed and how many were not', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      pageText.set('B', '[{Image src=\'notes.txt\'}]');
      rules.B = { readonly: true };
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      expect(sink).toHaveLength(2);
      expect(sink[1]).toMatchObject({ result: 'success', metadata: { phase: 'outcome', outcome: 'done', pagesChanged: 1, pagesNotUpdated: 1 } });
    });

    test('a failure to write that second record is logged and never undoes the rename', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      let calls = 0;
      const sinkManager = (manager as unknown as { engine: { getManager: (n: string) => { logAuditEvent: (e: Recorded) => Promise<string> } } }).engine.getManager('AuditManager');
      const first = sinkManager.logAuditEvent;
      sinkManager.logAuditEvent = (e: Recorded) => (++calls === 1 ? first(e) : Promise.reject(new Error('audit disk full')));
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).resolves.toMatchObject({ to: 'minutes.txt' });
      expect(await nameOf(id)).toBe('minutes.txt');
    });
  });

  describe('the review token', () => {
    test('a token that is not the one the review gave is refused as stale, with nothing changed', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      await expect(manager.renameAttachment(id, 'minutes.txt', 'not-a-token', person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      await expect(manager.renameAttachment(id, 'minutes.txt', '', person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      expect(await nameOf(id)).toBe('notes.txt');
      expect(saves).toEqual([]);
      expect(sink).toEqual([]);
    });

    test('it is bound to the new name: a review of one name cannot apply another', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await expect(manager.renameAttachment(id, 'other.txt', review.token, person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      expect(await nameOf(id)).toBe('notes.txt');
    });

    test('it is bound to the file: a review of one file cannot apply to another', async () => {
      const id = await upload('notes.txt', 'one');
      const other = await upload('other.txt', 'two');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await expect(manager.renameAttachment(other, 'minutes.txt', review.token, person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      expect(await nameOf(other)).toBe('other.txt');
    });

    test('it is bound to the old name and the file\'s stamp: another edit after the review makes it stale', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await new Promise((r) => setTimeout(r, 5));
      await provider.updateAttachmentMetadata(id, { description: 'edited meanwhile' });
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      expect(await nameOf(id)).toBe('notes.txt');
    });

    test('a rename by someone else after the review makes it stale', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await new Promise((r) => setTimeout(r, 5));
      await provider.updateAttachmentMetadata(id, { filename: 'elsewhere.txt' });
      await expect(manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'))).rejects.toMatchObject({ code: 'STALE' });
      expect(await nameOf(id)).toBe('elsewhere.txt');
    });

    test('the stale message says to look again', async () => {
      const id = await upload('notes.txt', 'one');
      const err = await manager.renameAttachment(id, 'minutes.txt', 'x', person('jim')).catch((e: unknown) => e as Error);
      expect((err as Error).message).toMatch(/look again/i);
    });
  });

  describe('two renames at once', () => {
    test('the second waits for the first and is refused as stale: one swap, one set of page saves', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      const jim = person('jim');
      const review = await manager.reviewRename(id, 'minutes.txt', jim);
      const results = await Promise.allSettled([
        manager.renameAttachment(id, 'minutes.txt', review.token, jim),
        manager.renameAttachment(id, 'minutes.txt', review.token, jim)
      ]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')[0].reason).toMatchObject({ code: 'STALE' });
      expect(saves).toHaveLength(1);
      expect(sink.filter((e) => (e.metadata as { phase?: string }).phase === 'start')).toHaveLength(1);
    });
  });

  describe('signals: one log line per outcome, stable name and fields, no file name', () => {
    const lines = (level: 'info' | 'warn' | 'error') => (logger[level] as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0]));

    test('attachment.rename.applied carries the id and the page counts', async () => {
      const id = await upload('notes.txt', 'one');
      pageText.set('A', '[{Image src=\'notes.txt\'}]');
      pageText.set('B', '[{Image src=\'notes.txt\'}]');
      rules.B = { readonly: true };
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim'));
      const line = lines('info').find((l) => l.includes('attachment.rename.applied'));
      expect(line).toContain(`id=${id}`);
      expect(line).toContain('updated=1');
      expect(line).toContain('skipped=1');
      expect(line).not.toMatch(/notes|minutes/);
    });

    test('attachment.rename.failed is an error line with the id when the swap fails', async () => {
      const id = await upload('notes.txt', 'one');
      const review = await manager.reviewRename(id, 'minutes.txt', person('jim'));
      vi.spyOn(provider, 'updateAttachmentMetadata').mockRejectedValue(new Error('disk full'));
      await manager.renameAttachment(id, 'minutes.txt', review.token, person('jim')).catch(() => undefined);
      const line = lines('error').find((l) => l.includes('attachment.rename.failed'));
      expect(line).toContain(`id=${id}`);
      expect(line).not.toMatch(/notes|minutes/);
    });

    test('attachment.rename.refused names the reason code for a refusal', async () => {
      const id = await upload('notes.txt', 'one');
      await upload('taken.txt', 'two');
      await manager.reviewRename(id, 'taken.txt', person('jim')).catch(() => undefined);
      await manager.reviewRename(id, 'notes.md', person('jim')).catch(() => undefined);
      await manager.renameAttachment(id, 'minutes.txt', 'stale', person('jim')).catch(() => undefined);
      await manager.reviewRename(id, 'minutes.txt', person('bob')).catch(() => undefined);
      const refused = lines('info').filter((l) => l.includes('attachment.rename.refused'));
      expect(refused.map((l) => /code=([A-Z_]+)/.exec(l)?.[1])).toEqual(['NAME_TAKEN', 'EXTENSION', 'STALE', 'FORBIDDEN']);
      expect(refused.every((l) => l.includes(`id=${id}`))).toBe(true);
    });

    test('attachment.rename.reviewed is logged for a review that changed nothing', async () => {
      const id = await upload('notes.txt', 'one');
      await manager.reviewRename(id, 'minutes.txt', person('jim'));
      expect(lines('info').some((l) => l.includes('attachment.rename.reviewed') && l.includes(`id=${id}`))).toBe(true);
      expect(await nameOf(id)).toBe('notes.txt');
    });
  });

  describe('a file in an encrypted vault', () => {
    const MOLLY = person('molly');
    const SECRET_FROM = 'cholesterol-labs.txt';
    const SECRET_TO = 'blood-results.txt';
    let id: string;

    beforeEach(async () => {
      const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
      const record = createEncryptedStore(kek);
      await fs.ensureDir(path.dirname(storeMetaPath(path.join(tmp, 'pages'), 'molly', STORE)));
      await fs.writeJson(storeMetaPath(path.join(tmp, 'pages'), 'molly', STORE), record);
      unlockPrivateStores('molly-sid', 'molly', kek);
      setUnlockedDek('molly-sid', STORE, unwrapDek(kek, record));
      assetDelete = 'permit';
      id = (await manager.uploadAttachment(bytes('labs'), info(SECRET_FROM, bytes('labs')), MOLLY, { place: { kind: 'vault', owner: 'molly', vault: STORE } })).identifier as string;
      sink.length = 0;
      for (const call of ['info', 'warn', 'error', 'debug'] as const) (logger[call] as unknown as { mockClear: () => void }).mockClear();
    });

    test('the owner renames it, and the record names the id and the vault and neither name', async () => {
      const review = await manager.reviewRename(id, SECRET_TO, MOLLY);
      const done = await manager.renameAttachment(id, SECRET_TO, review.token, MOLLY);
      expect(done.to).toBe(SECRET_TO);
      expect(sink.length).toBeGreaterThanOrEqual(1);
      for (const e of sink) {
        expect(e.eventType).toBe('asset-rename');
        expect(e.metadata).toMatchObject({ attachmentId: id, sealed: true, store: STORE });
        expect(JSON.stringify(e)).not.toContain('cholesterol');
        expect(JSON.stringify(e)).not.toContain('blood');
        expect(JSON.stringify(e)).not.toContain(SECRET_FROM);
        expect(JSON.stringify(e)).not.toContain(SECRET_TO);
      }
    });

    test('no log line carries either name, on success or on refusal', async () => {
      const review = await manager.reviewRename(id, SECRET_TO, MOLLY);
      await manager.renameAttachment(id, SECRET_TO, review.token, MOLLY);
      await manager.reviewRename(id, 'blood-results.md', MOLLY).catch(() => undefined);
      await manager.reviewRename(id, "it's.txt", MOLLY).catch(() => undefined);
      expect(logged()).not.toContain('cholesterol');
      expect(logged()).not.toContain('blood');
    });

    test('no error message carries either name', async () => {
      const refusals: Error[] = [];
      for (const name of ['blood-results.md', "blood'results.txt", SECRET_FROM]) {
        refusals.push(await manager.reviewRename(id, name, MOLLY).catch((e: unknown) => e as Error) as Error);
      }
      refusals.push(await manager.renameAttachment(id, SECRET_TO, 'stale', MOLLY).catch((e: unknown) => e as Error) as Error);
      for (const err of refusals) {
        expect(err).toBeInstanceOf(AttachmentRenameError);
        expect(err.message).not.toContain('cholesterol');
        expect(err.message).not.toContain('blood');
      }
    });

    test('a name held by another file of the same vault is refused in any case, and one held in the shared pool is not a clash', async () => {
      await manager.uploadAttachment(bytes('two'), info('Other.txt', bytes('two')), MOLLY, { place: { kind: 'vault', owner: 'molly', vault: STORE } });
      await upload('blood-results.txt', 'pool copy');
      const err = await manager.reviewRename(id, 'other.TXT', MOLLY).catch((e: unknown) => e as Error);
      expect(err).toMatchObject({ code: 'NAME_TAKEN' });
      expect((err as Error).message).not.toMatch(/Other\.txt|cholesterol/i);
      await expect(manager.reviewRename(id, SECRET_TO, MOLLY)).resolves.toMatchObject({ to: SECRET_TO });
    });

    test('someone else cannot rename it', async () => {
      assetDelete = 'silent';
      await expect(manager.reviewRename(id, SECRET_TO, person('bob'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    test('a failed swap leaves the vault file\'s name as it was and records the failure by id only', async () => {
      const review = await manager.reviewRename(id, SECRET_TO, MOLLY);
      vi.spyOn(provider, 'updateFileMetadataInStore').mockRejectedValue(new Error('disk full'));
      await expect(manager.renameAttachment(id, SECRET_TO, review.token, MOLLY)).rejects.toThrow(/not renamed/i);
      expect(sink.map((e) => e.result)).toEqual(['success', 'failure']);
      expect(JSON.stringify(sink)).not.toContain('cholesterol');
      expect(logged()).not.toContain('cholesterol');
      expect(logged()).not.toContain('blood');
    });
  });
});
