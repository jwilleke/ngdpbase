/**
 * PDF text on upload (#2767, slice 1): `put` has ICE read a PDF's text layer
 * and hands it to the file's record, where the asset search matches it under
 * the rules that already decide who may read the file. The original is kept
 * as uploaded; a PDF that cannot be read is kept all the same, and the
 * reason is logged.
 */

vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../PolicyEvaluator');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import FileManager from '../FileManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import logger from '../../utils/logger';
import { storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import { vettingWith } from '../../test-support/filesDoor';
import { resetPdfTextAccounts } from '../../ice/pdfText';
import { PNG_BYTES, deflateBombPage, operatorFloodPage, pdfWithPages, rawPdf } from '../../test-support/pdfFixtures';
import type { ActorContext } from '../../context/ActorContext';
import type { FilePlace } from '../../types/File';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const who = (username: string, roles: string[], extra: Record<string, unknown> = {}) => (markSubject({ username, roles, isAuthenticated: true, ...extra })) as ActorContext;
const editor = () => who('ed', ['editor', 'vault-owner']);
const other = () => who('rose', ['reader', 'vault-owner']);
const PUBLIC: FilePlace = { kind: 'public' };
const EDS_VAULT: FilePlace = { kind: 'vault', owner: 'ed', vault: 'default' };
const WORD = 'zyxwvutsr';
const BODY = `Quarterly ${WORD} reconciliation notes for the board meeting`;

describe('FileManager.put reads a PDF\'s text layer (#2767)', () => {
  let tmp: string;
  let pagesDir: string;
  let storageDir: string;
  let files: FileManager;
  let attachments: AttachmentManager;
  let provider: BasicAttachmentProvider;
  let overrides: Record<string, unknown>;

  beforeEach(async () => {
    overrides = {};
    resetPdfTextAccounts();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-pdftext-'));
    pagesDir = path.join(tmp, 'pages');
    storageDir = path.join(tmp, 'attachments');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'ed', 'default')));
    await fs.writeJson(storeMetaPath(pagesDir, 'ed', 'default'), { kind: 'default', encrypt: false, created: '2026-12-12T00:00:00.000Z' });
    const pdp = await pdpOver(shipped);
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.maxsize') return 10485760;
          if (key === 'ngdpbase.attachment.allowedtypes') return '';
          if (key in overrides) return overrides[key];
          return key in shipped ? shipped[key] : def;
        },
        getResolvedDataPath: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
          if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
          if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
          return def;
        }
      },
      PolicyDecisionPoint: pdp,
      ImportManager: vettingWith((key, fallback) => (key in overrides ? overrides[key] : key in shipped ? shipped[key] : fallback)),
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      PageManager: { getPrivatePageOwner: () => Promise.resolve(null) }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    attachments = new AttachmentManager(engine);
    provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    files = new FileManager(engine);
    managers.FileManager = files;
    vi.mocked(logger.warn).mockClear();
    vi.mocked(logger.info).mockClear();
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  const put = async (place: FilePlace, name: string, bytes: Buffer, mimeType = 'application/pdf') =>
    files.put(editor(), place, { bytes, info: { originalName: name, mimeType, size: bytes.length } });
  const publicHits = async (query: string) => (await provider.search({ query })).results.map(r => r.filename);
  const vaultHits = async (ctx: ActorContext, query: string) => (await attachments.searchPrivateStoreAttachments({ query }, ctx)).map(r => r.filename);

  test('a PDF whose word is in no title or file name is found by that word, in the public place', async () => {
    await put(PUBLIC, 'minutes.pdf', await pdfWithPages([BODY]));
    expect(await publicHits(WORD)).toEqual(['minutes.pdf']);
    expect(await publicHits('nothingofthekind')).toEqual([]);
  });

  test('in a vault, only its owner finds it', async () => {
    await put(EDS_VAULT, 'minutes.pdf', await pdfWithPages([BODY]));
    expect(await vaultHits(editor(), WORD)).toEqual(['minutes.pdf']);
    expect(await vaultHits(other(), WORD)).toEqual([]);
  });

  test('a PDF in a vault that is not sealed keeps its text in the store\'s index, not in the shared one', async () => {
    await put(EDS_VAULT, 'minutes.pdf', await pdfWithPages([BODY]));
    expect(await fs.readFile(path.join(storageDir, 'attachment-metadata.json'), 'utf8').catch(() => '')).not.toContain(WORD);
  });

  test('in a sealed vault the text is sealed with the index: not in the clear on disk, found only with the key', async () => {
    const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(kek);
    await fs.writeJson(storeMetaPath(pagesDir, 'ed', 'default'), record);
    unlockPrivateStores('ed-sid', 'ed', kek);
    setUnlockedDek('ed-sid', 'default', unwrapDek(kek, record));
    const owner = who('ed', ['editor', 'vault-owner'], { privateStoreHandle: 'ed-sid' });
    await files.put(owner, EDS_VAULT, { bytes: await pdfWithPages([BODY]), info: { originalName: 'minutes.pdf', mimeType: 'application/pdf', size: 1 } });
    const vaultDir = path.join(pagesDir, 'vaults', 'ed', 'default');
    for (const file of await fs.readdir(vaultDir, { recursive: true })) {
      const full = path.join(vaultDir, String(file));
      if ((await fs.stat(full)).isFile()) expect((await fs.readFile(full)).includes(WORD)).toBe(false);
    }
    expect(await vaultHits(owner, WORD)).toEqual(['minutes.pdf']);
  });

  test('the original is stored exactly as uploaded', async () => {
    const bytes = await pdfWithPages([BODY]);
    const stored = await put(PUBLIC, 'minutes.pdf', bytes);
    const kept = await provider.getAttachment(String(stored.identifier));
    expect(kept?.buffer.equals(bytes)).toBe(true);
  });

  test('a page under 30 characters is marked on the record as needing OCR', async () => {
    await put(PUBLIC, 'mixed.pdf', await pdfWithPages([BODY, 'ab', BODY]));
    const [record] = (await provider.search({ query: WORD })).results;
    expect(record.needsOcr).toEqual([2]);
  });

  test('a truncated PDF is saved anyway, found by its name, and the reason is logged', async () => {
    const whole = await pdfWithPages([BODY]);
    const stored = await put(PUBLIC, 'cut-off.pdf', whole.subarray(0, Math.floor(whole.length / 2)));
    expect(stored.identifier).toBeTruthy();
    expect(await publicHits('cut-off')).toEqual(['cut-off.pdf']);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/PDF text.*could not be read/));
  });

  test('an image misnamed .pdf is stored as the image it is, with no text taken from it', async () => {
    const stored = await put(PUBLIC, 'scan.pdf', PNG_BYTES);
    expect(stored.encodingFormat).toBe('image/png');
    const [record] = (await provider.search({ query: 'scan' })).results;
    expect(record.needsOcr).toBeUndefined();
  });

  test('a log line about a PDF never names it: a vault\'s file names are private', async () => {
    const whole = await pdfWithPages([BODY]);
    await put(EDS_VAULT, 'my-private-scan.pdf', whole.subarray(0, 200));
    const lines = vi.mocked(logger.warn).mock.calls.map(c => String(c[0]));
    expect(lines.some(l => /PDF text/.test(l))).toBe(true);
    expect(lines.some(l => l.includes('my-private-scan'))).toBe(false);
  });

  test('a PDF that takes too long is saved anyway: no text, the reason logged', async () => {
    // The memory limit is lifted so that only the time can stop it, whatever the speed of the machine.
    overrides['ngdpbase.import.engine.pdf-text.timeout-ms'] = 1500;
    overrides['ngdpbase.import.engine.pdf-text.max-memory-mb'] = 8000;
    const slow = await put(PUBLIC, 'slow.pdf', rawPdf([operatorFloodPage(2_000_000)]));
    expect(slow.identifier).toBeTruthy();
    expect(await publicHits('slow')).toEqual(['slow.pdf']);
    const lines = vi.mocked(logger.warn).mock.calls.map(c => String(c[0]));
    expect(lines.some(l => /PDF text.*took longer than the 1500 ms/.test(l))).toBe(true);
    expect(lines.some(l => /slow/.test(l))).toBe(false);
  }, 60_000);

  test('a PDF that outgrows the memory allowed is saved anyway: no text, the reason logged', async () => {
    // The time limit is far off so that only the memory can stop it, whatever the speed of the machine.
    overrides['ngdpbase.import.engine.pdf-text.timeout-ms'] = 50_000;
    overrides['ngdpbase.import.engine.pdf-text.max-memory-mb'] = 400;
    const bomb = await put(PUBLIC, 'bomb.pdf', rawPdf([await deflateBombPage(1024)]));
    expect(bomb.identifier).toBeTruthy();
    expect(await publicHits('bomb')).toEqual(['bomb.pdf']);
    const lines = vi.mocked(logger.warn).mock.calls.map(c => String(c[0]));
    expect(lines.some(l => /PDF text.*more memory than the 400 MB/.test(l))).toBe(true);
    expect(lines.some(l => /bomb/.test(l))).toBe(false);
  }, 60_000);

  describe('the total of stored text (#2771)', () => {
    const KEY = 'ngdpbase.import.engine.pdf-text.max-total-chars';
    const wordPdf = (word: string) => pdfWithPages([`Report ${word} with a body of sixty characters, give or take a few`]);
    const warned = (re: RegExp) => vi.mocked(logger.warn).mock.calls.some(c => re.test(String(c[0])));

    test('PDFs are stored until the total is reached; the next is kept with no text and a logged reason', async () => {
      overrides[KEY] = 150;
      await put(PUBLIC, 'one.pdf', await wordPdf('alphaword'));
      await put(PUBLIC, 'two.pdf', await wordPdf('bravoword'));
      expect(warned(/PDF text.*total/)).toBe(false);
      const third = await put(PUBLIC, 'three.pdf', await wordPdf('charlieword'));
      expect(third.identifier).toBeTruthy();
      expect(await publicHits('alphaword')).toEqual(['one.pdf']);
      expect(await publicHits('bravoword')).toEqual(['two.pdf']);
      expect(await publicHits('charlieword')).toEqual([]);
      expect(await publicHits('three')).toEqual(['three.pdf']);
      expect(warned(/PDF text not kept.*total.*150/)).toBe(true);
      expect(vi.mocked(logger.warn).mock.calls.some(c => /one\.pdf|two\.pdf|three\.pdf/.test(String(c[0])))).toBe(false);
    });

    test('the total is the text held now: deleting a file gives its room back', async () => {
      overrides[KEY] = 150;
      const one = await put(PUBLIC, 'one.pdf', await wordPdf('alphaword'));
      await put(PUBLIC, 'two.pdf', await wordPdf('bravoword'));
      await provider.deleteAttachment(String(one.identifier));
      await put(PUBLIC, 'three.pdf', await wordPdf('charlieword'));
      expect(await publicHits('charlieword')).toEqual(['three.pdf']);
    });

    test('the shared pool and each store are counted apart: a full pool leaves a vault its room, and a full vault the pool', async () => {
      overrides[KEY] = 70;
      await put(PUBLIC, 'pool.pdf', await wordPdf('poolword'));
      await put(PUBLIC, 'pool2.pdf', await wordPdf('pooltwoword'));
      expect(await publicHits('pooltwoword')).toEqual([]);
      await put(EDS_VAULT, 'vault.pdf', await wordPdf('vaultword'));
      await put(EDS_VAULT, 'vault2.pdf', await wordPdf('vaulttwoword'));
      expect(await vaultHits(editor(), 'vaultword')).toEqual(['vault.pdf']);
      expect(await vaultHits(editor(), 'vaulttwoword')).toEqual([]);
      expect(await vaultHits(editor(), 'vault2')).toEqual(['vault2.pdf']);
    });
  });

  test('two uploads at once with one turn to give: the one that waits too long is kept without text and a logged reason (#2772)', async () => {
    overrides['ngdpbase.import.engine.pdf-text.timeout-ms'] = 1500;
    overrides['ngdpbase.import.engine.pdf-text.max-concurrent'] = 1;
    overrides['ngdpbase.import.engine.pdf-text.max-wait-ms'] = 100;
    const flood = rawPdf([operatorFloodPage(2_000_000)]);
    const [a, b] = await Promise.all([put(PUBLIC, 'first.pdf', flood), put(PUBLIC, 'second.pdf', rawPdf([operatorFloodPage(1_999_999)]))]);
    expect(a.identifier).toBeTruthy();
    expect(b.identifier).toBeTruthy();
    const lines = vi.mocked(logger.warn).mock.calls.map(c => String(c[0]));
    expect(lines.some(l => /PDF text.*waited more than the 100 ms/.test(l))).toBe(true);
    expect(lines.some(l => /first|second/.test(l))).toBe(false);
  }, 30_000);

  test('an import run whose PDF stalls is paused after breaker-failures, and the pause is the run\'s: an upload by hand is read (#2774)', async () => {
    overrides['ngdpbase.import.engine.pdf-text.timeout-ms'] = 1500;
    overrides['ngdpbase.import.engine.pdf-text.max-memory-mb'] = 8000;
    overrides['ngdpbase.import.engine.pdf-text.breaker-failures'] = 1;
    await files.put(who('importer', ['editor']), PUBLIC, { bytes: rawPdf([operatorFloodPage(2_000_000)]), info: { originalName: 'stall.pdf', mimeType: 'application/pdf', size: 1 } }, { importRun: 'run-1' });
    const second = await files.put(who('importer', ['editor']), PUBLIC, { bytes: await pdfWithPages([BODY]), info: { originalName: 'fine.pdf', mimeType: 'application/pdf', size: 1 } }, { importRun: 'run-1' });
    expect(second.identifier).toBeTruthy();
    expect(await publicHits(WORD)).toEqual([]);
    const lines = vi.mocked(logger.warn).mock.calls.map(c => String(c[0]));
    expect(lines.some(l => /PDF text.*paused for this import run/.test(l))).toBe(true);
    await files.put(who('rose', ['editor']), PUBLIC, { bytes: await pdfWithPages(['Another note with the word qqzzpp in it, not the same file']), info: { originalName: 'by-hand.pdf', mimeType: 'application/pdf', size: 1 } });
    expect(await publicHits('qqzzpp')).toEqual(['by-hand.pdf']);
  }, 60_000);
});
