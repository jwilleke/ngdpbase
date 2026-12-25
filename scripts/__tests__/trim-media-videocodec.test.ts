/**
 * trim-media-videocodec (#3077): trims padded `videoCodec` values in a media
 * index file, backs the file up outside its folder first, and refuses to write
 * when the file changed while the script ran.
 */
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { countVideoCodecs, trimVideoCodecs, trimMediaIndex } from '../trim-media-videocodec';

type Items = Record<string, { metadata: Record<string, unknown> }>;

function sampleItems(): Items {
  return {
    a: { metadata: { videoCodec: 'dvc ' } },
    b: { metadata: { videoCodec: 'avc1' } },
    c: { metadata: { videoCodec: ' h264' } },
    d: { metadata: { videoCodec: '   ' } },
    e: { metadata: {} },
    f: { metadata: { title: 'photo' } }
  };
}

describe('countVideoCodecs (#3077)', () => {
  test('counts entries with a codec, and how many of them are padded', () => {
    expect(countVideoCodecs(sampleItems())).toEqual({ entries: 6, withCodec: 4, padded: 3 });
  });
});

describe('trimVideoCodecs (#3077)', () => {
  test('trims padded codecs, drops a blank one, leaves the rest alone', () => {
    const items = sampleItems();
    const changed = trimVideoCodecs(items);
    expect(changed).toBe(3);
    expect(items['a'].metadata.videoCodec).toBe('dvc');
    expect(items['b'].metadata.videoCodec).toBe('avc1');
    expect(items['c'].metadata.videoCodec).toBe('h264');
    expect('videoCodec' in items['d'].metadata).toBe(false);
    expect(items['f'].metadata).toEqual({ title: 'photo' });
  });

  test('a second pass changes nothing', () => {
    const items = sampleItems();
    trimVideoCodecs(items);
    expect(trimVideoCodecs(items)).toBe(0);
  });
});

describe('trimMediaIndex (#3077)', () => {
  let dir: string;
  let liveDir: string;
  let backupDir: string;
  let indexFile: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trim-codec-test-'));
    liveDir = path.join(dir, 'live');
    backupDir = path.join(dir, 'backup');
    await fs.ensureDir(liveDir);
    indexFile = path.join(liveDir, 'media-index.json');
    await fs.writeJson(indexFile, { version: 1, updatedAt: 'x', items: sampleItems() }, { spaces: 2 });
  });

  afterEach(async () => {
    await fs.remove(dir);
  });

  test('a dry run reports counts and writes nothing', async () => {
    const before = await fs.readFile(indexFile, 'utf8');
    const report = await trimMediaIndex({ indexFile, backupDir, apply: false });
    expect(report).toMatchObject({ applied: false, before: { padded: 3 }, after: { padded: 0 }, changed: 3, backupFile: null });
    expect(await fs.readFile(indexFile, 'utf8')).toBe(before);
    expect(await fs.pathExists(backupDir)).toBe(false);
  });

  test('apply backs up the original outside the live folder, then trims', async () => {
    const before = await fs.readFile(indexFile, 'utf8');
    const report = await trimMediaIndex({ indexFile, backupDir, apply: true });
    expect(report.applied).toBe(true);
    expect(report.backupFile).not.toBeNull();
    expect(path.dirname(report.backupFile as string)).toBe(backupDir);
    expect(await fs.readFile(report.backupFile as string, 'utf8')).toBe(before);

    const written = (await fs.readJson(indexFile)) as { items: Items };
    expect(countVideoCodecs(written.items)).toEqual({ entries: 6, withCodec: 3, padded: 0 });
    expect(report.after).toEqual({ entries: 6, withCodec: 3, padded: 0 });
    expect(await fs.readdir(liveDir)).toEqual(['media-index.json']);
  });

  test('refuses a backup folder that is the live folder', async () => {
    await expect(trimMediaIndex({ indexFile, backupDir: liveDir, apply: true })).rejects.toThrow(/backup/i);
  });

  test('refuses to write when the file changed during the run', async () => {
    const before = await fs.readFile(indexFile, 'utf8');
    await expect(
      trimMediaIndex({
        indexFile,
        backupDir,
        apply: true,
        beforeWrite: async () => {
          await fs.writeJson(indexFile, { version: 1, updatedAt: 'later', items: {} }, { spaces: 2 });
        }
      })
    ).rejects.toThrow(/changed while/i);
    expect(await fs.readFile(indexFile, 'utf8')).not.toBe(before);
    expect((await fs.readJson(indexFile)).updatedAt).toBe('later');
    expect(await fs.readdir(liveDir)).toEqual(['media-index.json']);
  });

  test('rejects a file that is not a media index', async () => {
    await fs.writeJson(indexFile, { hello: 'world' });
    await expect(trimMediaIndex({ indexFile, backupDir, apply: true })).rejects.toThrow(/media index/i);
  });

  test('with nothing to trim, writes no backup and leaves the file alone', async () => {
    await fs.writeJson(indexFile, { version: 1, updatedAt: 'x', items: { a: { metadata: { videoCodec: 'dvc' } } } }, { spaces: 2 });
    const before = await fs.readFile(indexFile, 'utf8');
    const report = await trimMediaIndex({ indexFile, backupDir, apply: true });
    expect(report).toMatchObject({ changed: 0, backupFile: null });
    expect(await fs.readFile(indexFile, 'utf8')).toBe(before);
    expect(await fs.pathExists(backupDir)).toBe(false);
  });
});
