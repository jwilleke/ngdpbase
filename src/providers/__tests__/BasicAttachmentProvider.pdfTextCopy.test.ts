/**
 * A file copied from one store to another (a page moving between vaults,
 * #1842) is held to the destination's total of PDF text, as an upload is
 * (#2771): past it the file arrives without its text.
 */
vi.unmock('../BasicAttachmentProvider');

import path from 'path';
import fs from 'fs-extra';
import os from 'os';
import BasicAttachmentProvider from '../BasicAttachmentProvider';
import logger from '../../utils/logger';
import { PLAIN_FILE_IO } from '../../utils/privateStoreFiles';
import { pdfWithPages } from '../../test-support/pdfFixtures';

const TEXT = 'x'.repeat(60);

describe('copyStoreFileToStore and the PDF text total (#2771)', () => {
  let tmp: string;
  let provider: BasicAttachmentProvider;
  let max: number;
  const store = (name: string) => ({ owner: 'ed', store: name, io: PLAIN_FILE_IO });
  const put = async (name: string, file: string, text: string) =>
    provider.storeFileInStore(store(name), await pdfWithPages([file]), {
      originalName: `${file}.pdf`, mimeType: 'application/pdf', description: '', textLayer: { text, needsOcr: [] }
    });

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'attach-copy-'));
    max = 100;
    const config = {
      getProperty: (key: string, fallback: unknown) => key === 'ngdpbase.import.engine.pdf-text.max-total-chars' ? max : key === 'ngdpbase.attachment.maxsize' ? 10485760 : key === 'ngdpbase.attachment.allowedtypes' ? '' : fallback,
      getResolvedDataPath: (key: string, fallback: unknown) => {
        if (key === 'ngdpbase.attachment.provider.basic.storagedir') return path.join(tmp, 'attachments');
        if (key === 'ngdpbase.attachment.metadatafile') return path.join(tmp, 'attachments', 'attachment-metadata.json');
        if (key === 'ngdpbase.page.provider.filesystem.storagedir') return path.join(tmp, 'pages');
        return fallback;
      }
    };
    await fs.ensureDir(path.join(tmp, 'attachments'));
    provider = new BasicAttachmentProvider({ getManager: (name: string) => (name === 'ConfigurationManager' ? config : null) } as never);
    await provider.initialize();
    vi.mocked(logger.warn).mockClear();
  });

  afterEach(async () => { await fs.remove(tmp); });

  test('a copy that fits keeps its text', async () => {
    const source = await put('a', 'one', TEXT);
    const copy = await provider.copyStoreFileToStore(store('a'), store('b'), source.id, 'Page');
    expect(copy).toMatchObject({ bodyText: TEXT, needsOcr: [] });
  });

  test('a copy that would pass the destination\'s total arrives without its text, and the reason is logged', async () => {
    const source = await put('a', 'one', TEXT);
    await put('b', 'two', TEXT);
    const copy = await provider.copyStoreFileToStore(store('a'), store('b'), source.id, 'Page');
    expect(copy).not.toBeNull();
    expect(copy?.bodyText).toBeUndefined();
    expect(copy?.needsOcr).toBeUndefined();
    expect(vi.mocked(logger.warn).mock.calls.some(c => /PDF text not kept.*total/.test(String(c[0])))).toBe(true);
    const held = (await provider.listFilesInStore(store('b'))).filter(f => f.bodyText).length;
    expect(held).toBe(1);
  });
});
