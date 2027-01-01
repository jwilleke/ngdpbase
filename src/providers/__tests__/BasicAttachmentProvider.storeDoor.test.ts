/**
 * #1629: AssetProvider.store() goes through the asset-upload door, and image
 * details are extracted for every upload through that door.
 */
vi.unmock('../BasicAttachmentProvider');

import path from 'path';
import fs from 'fs-extra';
import os from 'os';
import sharp from 'sharp';

import BasicAttachmentProvider from '../BasicAttachmentProvider';

function makeEngine(storageDir: string, pagesDir: string, fileManager: unknown) {
  const configManager = {
    getProperty: vi.fn().mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'ngdpbase.attachment.maxsize') return 10485760;
      if (key === 'ngdpbase.attachment.allowedtypes') return '';
      if (key === 'ngdpbase.attachment.provider.basic.hashmethod') return 'sha256';
      return defaultValue;
    }),
    getResolvedDataPath: vi.fn().mockImplementation((key: string, defaultValue: unknown) => {
      if (key === 'ngdpbase.attachment.provider.basic.storagedir') return storageDir;
      if (key === 'ngdpbase.attachment.metadatafile') return path.join(storageDir, 'attachment-metadata.json');
      if (key === 'ngdpbase.page.provider.filesystem.storagedir') return pagesDir;
      return defaultValue;
    })
  };
  return {
    getManager: vi.fn().mockImplementation((name: string) => {
      if (name === 'ConfigurationManager') return configManager;
      if (name === 'FileManager') return fileManager;
      return null;
    })
  };
}

describe('#1629 store() and the upload door', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'attach-door-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
  });

  afterEach(async () => {
    await fs.remove(tmp);
  });

  it('store() calls FileManager.put with the acting context and explicit place (#3466)', async () => {

    const fileManager = {
      put: vi.fn(async (_ctx: unknown, _place: unknown, file: { bytes: Buffer; info: { originalName: string; mimeType: string; size: number } }) =>
        provider.storeAttachment(file.bytes, file.info, {}, { username: 'alice' }))
    };
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, fileManager));
    await provider.initialize();

    const ctx = { username: 'alice', roles: ['contributor'], isAuthenticated: true };
    const bytes = Buffer.from('hello');
    const place = { kind: 'public' as const };
    const record = await provider.store(bytes, { originalName: 'a.txt', mimeType: 'text/plain', size: bytes.length, place }, ctx);

    expect(fileManager.put).toHaveBeenCalledTimes(1);
    const [passedCtx, passedPlace, file, options] = fileManager.put.mock.calls[0] as unknown as [unknown, unknown, { info: unknown }, unknown];
    expect(passedCtx).toBe(ctx);
    expect(passedPlace).toEqual(place);
    expect(file.info).toEqual({ originalName: 'a.txt', mimeType: 'text/plain', size: 5 });
    expect(options).toEqual({ description: undefined });
    expect(record.filename).toBe('a.txt');
  });

  it('storeAttachment() says when the bytes were already held, and returns them under their own name (#2130)', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    const bytes = Buffer.from('same bytes');
    const first = await provider.storeAttachment(bytes, { originalName: 'scan0042.txt', mimeType: 'text/plain', size: bytes.length }, {}, { username: 'alice' });
    expect(first.alreadyHeld).toBeUndefined();
    const again = await provider.storeAttachment(bytes, { originalName: 'Tax return.txt', mimeType: 'text/plain', size: bytes.length }, {}, { username: 'alice' });
    expect(again).toMatchObject({ alreadyHeld: true, identifier: first.identifier, name: 'scan0042.txt' });
  });

  it('storeAttachment() hashes the bytes once per upload, never twice on the request path (#2130)', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    const hash = vi.spyOn(provider as unknown as { generateAttachmentId: (b: Buffer) => string }, 'generateAttachmentId');
    const bytes = Buffer.from('hash me once');
    await provider.storeAttachment(bytes, { originalName: 'a.txt', mimeType: 'text/plain', size: bytes.length }, {}, { username: 'alice' });
    expect(hash).toHaveBeenCalledTimes(1);
    await provider.storeAttachment(bytes, { originalName: 'b.txt', mimeType: 'text/plain', size: bytes.length }, {}, { username: 'alice' });
    expect(hash).toHaveBeenCalledTimes(2);
  });

  it('store() refuses when the door is unavailable', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    await expect(provider.store(Buffer.from('x'), { originalName: 'x.txt', mimeType: 'text/plain', size: 1, place: { kind: 'public' } }, { username: 'a' }))
      .rejects.toThrow(/FileManager is not available/);
  });

  it('storeAttachment records image dimensions for an image upload', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#ff0000' } }).png().toBuffer();
    const meta = await provider.storeAttachment(png, { originalName: 'r.png', mimeType: 'image/png', size: png.length }, {}, { username: 'alice' });
    const record = await provider.getById(String(meta.id));
    expect(record?.dimensions).toMatchObject({ width: 3, height: 2 });
    expect(record?.metadata).toMatchObject({ colorSpace: 'srgb' });
  });
});

describe('#1926 the uploader is recorded by username', () => {
  let tmp: string;
  let storageDir: string;
  let pagesDir: string;

  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'attach-uploader-'));
    storageDir = path.join(tmp, 'attachments');
    pagesDir = path.join(tmp, 'pages');
    await fs.ensureDir(storageDir);
    await fs.ensureDir(pagesDir);
  });

  afterEach(async () => {
    await fs.remove(tmp);
  });

  it('records the username as author and editor, and never the email', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    const bytes = Buffer.from('by alice');
    const meta = await provider.storeAttachment(bytes, { originalName: 'a.txt', mimeType: 'text/plain', size: bytes.length }, {}, { username: 'alice', email: 'alice@example.test' });
    expect(meta.uploadedBy).toBe('alice');
    const record = await provider.getById(String(meta.id));
    expect(record?.author).toBe('alice');
    const onDisk = await fs.readFile(path.join(storageDir, 'attachment-metadata.json'), 'utf8');
    expect(JSON.parse(onDisk)).toBeDefined();
    expect(onDisk).toMatch(/"editor":\s*\{[^}]*"name":\s*"alice"/);
    expect(onDisk).not.toContain('alice@example.test');
    expect(onDisk).not.toContain('Unknown');
  });

  it('refuses an upload naming no username, and writes nothing', async () => {
    const provider = new BasicAttachmentProvider(makeEngine(storageDir, pagesDir, null));
    await provider.initialize();
    const before = await fs.readdir(storageDir);
    const bytes = Buffer.from('nobody');
    const info = { originalName: 'n.txt', mimeType: 'text/plain', size: bytes.length };
    await expect(provider.storeAttachment(bytes, info, {}, { email: 'someone@example.test' })).rejects.toThrow(/username/);
    await expect(provider.storeAttachment(bytes, info, {}, null)).rejects.toThrow(/username/);
    expect(await fs.readdir(storageDir)).toEqual(before);
  });
});
