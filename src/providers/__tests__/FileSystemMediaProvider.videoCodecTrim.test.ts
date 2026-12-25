/**
 * Issue #3077: ExifTool reports DV camcorder files with `VideoCodec: 'dvc '`
 * (trailing space). The media index must store `dvc`, so a comparison or a
 * grouping on the stored value does not need to know about the padding.
 *
 * Drives `rebuild() -> scan() -> processFile()` the way the #771 test does and
 * reads the stored entry back.
 */

vi.unmock('../FileSystemMediaProvider');

import { vi, describe, it, expect, beforeEach } from 'vitest';

vi.mock('exiftool-vendored', () => ({
  ExifTool: class MockExifTool {
    async read(_path: string) { return {}; }
    async end() {}
  },
  ExifDateTime: class ExifDateTime {}
}));

vi.mock('sharp', () => ({ default: () => ({}) }));

vi.mock('fs-extra', () => {
  const stubs = {
    pathExists: vi.fn().mockResolvedValue(true),
    readJson: vi.fn().mockResolvedValue({}),
    writeJson: vi.fn().mockResolvedValue(undefined),
    ensureDir: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
    stat: vi.fn()
  };
  return { ...stubs, default: stubs };
});

import FileSystemMediaProvider from '../FileSystemMediaProvider';
import fs from 'fs-extra';

const minimalConfig = {
  folders: ['/store'],
  ignoreDirs: [],
  maxDepth: 5,
  indexFile: '/tmp/test-media-index.json',
  thumbnailDir: '/tmp/test-thumbs',
  thumbnailSizes: '300x300',
  metadataPriority: ['EXIF', 'IPTC', 'XMP'],
  readonly: true,
  extensions: new Set(['mp4', 'mov'])
};

type IndexShape = Record<string, { metadata: Record<string, unknown> }>;

describe('FileSystemMediaProvider stores a trimmed videoCodec (#3077)', () => {
  let provider: FileSystemMediaProvider;

  beforeEach(() => {
    provider = new FileSystemMediaProvider(minimalConfig);
    vi.mocked(fs.stat).mockResolvedValue({ mtimeMs: 1717000000000, mtime: new Date('2024-05-29') } as never);
  });

  async function indexedMetadata(tags: Record<string, unknown>): Promise<Record<string, unknown>> {
    const file = '/store/clip.mov';
    (provider as unknown as { collectFilePaths: () => Promise<unknown> }).collectFilePaths =
      async () => ({ files: [file], skipped: [], dirErrors: 0 });
    (provider as unknown as { exiftoolInstance: unknown }).exiftoolInstance = {
      async read() { return tags; },
      async end() {}
    };
    await provider.rebuild();
    const id = (provider as unknown as { generateId: (p: string) => string }).generateId(file);
    return (provider as unknown as { index: IndexShape }).index[id].metadata;
  }

  it('stores `dvc` for a DV file whose VideoCodec is `dvc ` with a trailing space', async () => {
    const metadata = await indexedMetadata({ VideoCodec: 'dvc ' });
    expect(metadata.videoCodec).toBe('dvc');
  });

  it('trims a leading space as well', async () => {
    const metadata = await indexedMetadata({ VideoCodec: ' dvc ' });
    expect(metadata.videoCodec).toBe('dvc');
  });

  it('trims the CompressorID fallback when VideoCodec is absent', async () => {
    const metadata = await indexedMetadata({ CompressorID: 'dvc ' });
    expect(metadata.videoCodec).toBe('dvc');
  });

  it('leaves an unpadded codec as it is', async () => {
    const metadata = await indexedMetadata({ VideoCodec: 'avc1' });
    expect(metadata.videoCodec).toBe('avc1');
  });

  it('stores no codec when the tag is only whitespace', async () => {
    const metadata = await indexedMetadata({ VideoCodec: '  ' });
    expect(metadata.videoCodec).toBeUndefined();
  });
});
