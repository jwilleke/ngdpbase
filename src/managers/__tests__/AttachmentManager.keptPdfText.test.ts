/**
 * A kept PDF's text, read by the add-on that kept it (#2814).
 *
 * ICE `keepOriginal` stores a receiver's original in its user's vault through
 * `uploadAttachment`, and #2767 already puts the PDF's text layer on that
 * vault entry (`bodyText`, `needsOcr`). `getStoreFileText` is the read side:
 * the owner's own vault, the same read rules as the file, one extractor, and
 * no text in any record.
 */

vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../PolicyEvaluator');

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import AttachmentManager from '../AttachmentManager';
import BasicAttachmentProvider from '../../providers/BasicAttachmentProvider';
import { storeMetaPath } from '../../utils/privateStorePath';
import { TEST_PRIVATE_STORE_KDF, createEncryptedStore, createUserKeys, unwrapDek } from '../../utils/privateStoreCrypto';
import { clearUnlockedPrivateStores, lockPrivateStores, setUnlockedDek, unlockPrivateStores } from '../../utils/privateStoreUnlock';
import { mayActInPrivateContainer } from '../../utils/privateStoreAccess';
import { pdpOver } from '../../test-support/policyDecisionPoint';
import { coreVetting, vettingWith, withFilesDoor } from '../../test-support/filesDoor';
import { resetPdfTextAccounts } from '../../ice/pdfText';
import { PNG_BYTES, pdfWithPages } from '../../test-support/pdfFixtures';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../config/app-default-config.json'), 'utf8')) as Record<string, unknown>;
const who = (username: string, roles: string[], extra: Record<string, unknown> = {}) => (markSubject({ username, roles, isAuthenticated: true, ...extra })) as ActorContext;
const WORD = 'zyxwvutsr';
const BODY = `Quarterly ${WORD} reconciliation notes for the board meeting`;
const STORE = 'default';

describe('AttachmentManager.getStoreFileText: the text of a kept PDF (#2814)', () => {
  let tmp: string;
  let pagesDir: string;
  let attachments: AttachmentManager;

  const editor = () => who('ed', ['editor', 'vault-owner']);
  const other = () => who('rose', ['reader', 'vault-owner']);

  /** What an add-on's `keepOriginal` does: keep the file in the user's vault through the upload door. */
  const keep = async (ctx: ActorContext, name: string, bytes: Buffer, mimeType = 'application/pdf') =>
    attachments.uploadAttachment(bytes, { originalName: name, mimeType, size: bytes.length }, ctx, { place: { kind: 'vault', owner: ctx.username, vault: STORE }, description: 'original' });

  beforeEach(async () => {
    resetPdfTextAccounts();
    clearUnlockedPrivateStores();
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kept-pdf-text-'));
    pagesDir = path.join(tmp, 'pages');
    const storageDir = path.join(tmp, 'attachments');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(path.dirname(storeMetaPath(pagesDir, 'ed', STORE)));
    await fs.writeJson(storeMetaPath(pagesDir, 'ed', STORE), { kind: 'default', encrypt: false, created: '2026-12-16T00:00:00.000Z' });
    const pdp = await pdpOver(shipped);
    const managers: Record<string, unknown> = {
      ConfigurationManager: {
        getProperty: (key: string, def: unknown) => {
          if (key === 'ngdpbase.attachment.maxsize') return 10485760;
          if (key === 'ngdpbase.attachment.allowedtypes') return '';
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
      ImportManager: vettingWith((key, fallback) => (key in shipped ? shipped[key] : fallback)),
      AuditManager: { logAuditEvent: vi.fn().mockResolvedValue('evt'), flushAuditQueue: () => Promise.resolve() },
      PolicyInformationPoint: {
        canAccessPrivateContainer: (subject: ActorContext, owner: string) => mayActInPrivateContainer(subject, owner),
        canUserAccessPage: () => Promise.resolve(true)
      },
      PageManager: { getPrivatePageOwner: () => Promise.resolve(null) }
    };
    const engine = { getManager: (name: string) => managers[name] ?? null } as never;
    attachments = new AttachmentManager(engine);
    const provider = new BasicAttachmentProvider(engine);
    await provider.initialize();
    (attachments as unknown as { attachmentProvider: unknown }).attachmentProvider = provider;
    managers.AttachmentManager = attachments;
    withFilesDoor(attachments);
  });

  afterEach(async () => {
    clearUnlockedPrivateStores();
    await fs.remove(tmp);
  });

  test('a PDF kept in the owner\'s vault gives its text to the owner, as the one extractor read it', async () => {
    const bytes = await pdfWithPages([BODY]);
    const kept = await keep(editor(), 'minutes.pdf', bytes);
    const vetted = await coreVetting.vetFile({ name: 'minutes.pdf', bytes, mediaType: 'application/pdf' });
    expect(vetted.text?.text).toContain(WORD);
    expect(await attachments.getStoreFileText(String(kept.identifier), editor())).toEqual({ text: vetted.text?.text, needsOcr: vetted.text?.needsOcr });
  });

  test('a page with too little text is marked as needing OCR, and the file is kept all the same', async () => {
    const kept = await keep(editor(), 'mixed.pdf', await pdfWithPages([BODY, 'ab', BODY]));
    const read = await attachments.getStoreFileText(String(kept.identifier), editor());
    expect(read?.needsOcr).toEqual([2]);
    expect(read?.text).toContain(WORD);
  });

  test('a scanned PDF with no readable text says every page needs OCR', async () => {
    const kept = await keep(editor(), 'scan.pdf', await pdfWithPages(['ab', 'cd']));
    expect(await attachments.getStoreFileText(String(kept.identifier), editor())).toMatchObject({ needsOcr: [1, 2] });
  });

  test('another user gets nothing, and cannot tell a file they may not read from one that is not there', async () => {
    const kept = await keep(editor(), 'minutes.pdf', await pdfWithPages([BODY]));
    expect(await attachments.getStoreFileText(String(kept.identifier), other())).toBeNull();
    expect(await attachments.getStoreFileText('no-such-file', editor())).toBeNull();
  });

  test('a file with no text layer read (an image) gives null', async () => {
    const kept = await keep(editor(), 'photo.png', PNG_BYTES, 'image/png');
    expect(await attachments.getStoreFileText(String(kept.identifier), editor())).toBeNull();
  });

  test('the text is in no record: not on the keep result, and not in the listing', async () => {
    const kept = await keep(editor(), 'minutes.pdf', await pdfWithPages([BODY]));
    expect(JSON.stringify(kept)).not.toContain(WORD);
    expect(JSON.stringify(await attachments.getPrivateStoreAttachment(String(kept.identifier), editor()).then(r => r?.metadata))).not.toContain(WORD);
  });

  test('in a sealed vault the text is readable with the key and only then', async () => {
    const { kek } = await createUserKeys('pw', { kdf: TEST_PRIVATE_STORE_KDF });
    const record = createEncryptedStore(kek);
    await fs.writeJson(storeMetaPath(pagesDir, 'ed', STORE), record);
    unlockPrivateStores('ed-sid', 'ed', kek);
    setUnlockedDek('ed-sid', STORE, unwrapDek(kek, record));
    const owner = who('ed', ['editor', 'vault-owner'], { privateStoreHandle: 'ed-sid' });
    const kept = await keep(owner, 'minutes.pdf', await pdfWithPages([BODY]));
    expect((await attachments.getStoreFileText(String(kept.identifier), owner))?.text).toContain(WORD);
    lockPrivateStores('ed-sid');
    expect(await attachments.getStoreFileText(String(kept.identifier), owner)).toBeNull();
  });
});
