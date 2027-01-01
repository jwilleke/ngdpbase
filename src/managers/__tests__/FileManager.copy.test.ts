/**
 * The files migration copy (#1859, slice 5 of epic #1851): each pool file and
 * each of the operator's own unsealed vault files becomes a file record with
 * its bytes, from a fixture data folder, through the operator door as
 * `npm run files:migration:copy` opens it. Originals are only read; another
 * person's vault and a sealed vault are skipped and listed, never written to
 * the public place.
 */

vi.unmock('../../providers/BasicAttachmentProvider');
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import crypto from 'crypto';
import fs from 'fs-extra';
import matter from 'gray-matter';
import os from 'os';
import path from 'path';
import FileManager from '../FileManager';
import PageManager from '../PageManager';
import { jobContextFromOperator } from '../../context/JobContext';
import { storeFileIndexPath, storeMetaPath, privateStoreAttachmentsDir, privatePageFilePath } from '../../utils/privateStorePath';

const OPERATOR = jobContextFromOperator('jim', 'copy test');
const JIM_ID = 'urn:uuid:11111111-1111-4111-8111-111111111111';
const MOLLY_ID = 'urn:uuid:22222222-2222-4222-8222-222222222222';

const sha = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');

/** Every file under `root`: its bytes' hash and modification time. */
async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  async function walk(dir: string): Promise<void> {
    for (const d of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, d.name);
      const stat = await fs.stat(full);
      if (d.isDirectory()) await walk(full);
      else out[path.relative(root, full)] = `${sha(await fs.readFile(full))} ${stat.mtimeMs}`;
    }
  }
  await walk(root);
  return out;
}

/** The records (`*.file` with their `.bin`) a folder holds, not its subfolders. */
async function recordsIn(dir: string): Promise<Array<{ title: string; meta: Record<string, unknown>; bytes: Buffer | null }>> {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.file'));
  const out = [];
  for (const n of names) {
    const meta = matter(await fs.readFile(path.join(dir, n), 'utf8')).data as Record<string, unknown>;
    const bin = path.join(dir, n.replace(/\.file$/, '.bin'));
    out.push({ title: String(meta.title), meta, bytes: (await fs.pathExists(bin)) ? await fs.readFile(bin) : null });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}

describe('files migration copy (#1859)', () => {
  let tmp: string;
  let fast: string;
  let slow: string;
  let pagesDir: string;
  let audit: Array<Record<string, unknown>>;
  const sink = () => ({ logAuditEvent: async (e: Record<string, unknown>) => { audit.push(e); return 'id'; }, flushAuditQueue: async () => {} });
  const saved = { FAST_STORAGE: process.env.FAST_STORAGE, SLOW_STORAGE: process.env.SLOW_STORAGE, INSTANCE_DATA_FOLDER: process.env.INSTANCE_DATA_FOLDER };

  function poolRecord(id: string, name: string, author: string | null, dateCreated: string) {
    return {
      '@context': 'https://schema.org', '@type': 'CreativeWork', identifier: id, name, description: '',
      ...(author ? { author: { '@type': 'Person', name: author } } : {}),
      dateCreated, dateModified: dateCreated, encodingFormat: 'text/plain', contentSize: Buffer.byteLength(`txt ${id}`),
      url: `/attachments/${id}`, storageLocation: path.join(slow, 'attachments', `${id}.txt`), mentions: []
    };
  }

  async function person(id: string, identifier: string): Promise<void> {
    await fs.outputJson(path.join(fast, 'persons', `${id.slice(9)}.json`), {
      '@context': 'https://schema.org', '@type': 'Person', '@id': id, identifier, name: identifier, additionalType: 'user'
    });
  }

  async function open(): Promise<FileManager> {
    return FileManager.openForOperator({ copy: { audit: sink() } });
  }

  beforeEach(async () => {
    audit = [];
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'files-copy-'));
    fast = path.join(tmp, 'fast');
    slow = path.join(tmp, 'slow');
    pagesDir = path.join(slow, 'pages');
    process.env.FAST_STORAGE = fast;
    process.env.SLOW_STORAGE = slow;
    delete process.env.INSTANCE_DATA_FOLDER;
    await fs.outputJson(path.join(fast, 'config', 'app-custom-config.json'), {
      'ngdpbase.files.migration.owner-map': { 'molly@example.com': 'molly' },
      'ngdpbase.files.migration.default-owner': 'jim'
    });
    await person(JIM_ID, 'jim');
    await person(MOLLY_ID, 'molly');

    // Pool: three different files named route.txt, and one mapped to molly.
    const attachments = path.join(slow, 'attachments');
    const records = [
      poolRecord('r1', 'route.txt', 'jim', '2026-01-01T00:00:00.000Z'),
      poolRecord('r2', 'route.txt', 'Unknown', '2026-01-02T00:00:00.000Z'),
      poolRecord('r3', 'route.txt', 'molly@example.com', '2026-01-03T00:00:00.000Z'),
      poolRecord('x1', 'map.txt', MOLLY_ID, '2026-01-04T00:00:00.000Z'),
      poolRecord('x2', 'other.txt', 'jim', '2026-01-05T00:00:00.000Z')
    ];
    for (const r of records) await fs.outputFile(path.join(attachments, `${r.identifier}.txt`), `txt ${r.identifier}`);
    await fs.outputJson(path.join(attachments, 'attachment-metadata.json'), {
      '@context': 'https://schema.org', '@type': 'ItemList', name: 'attachments', description: 'fixture', attachments: records
    });

    const vaultEntry = (owner: string, id: string, name: string) => ({
      id, fileName: `${id}.txt`, name, encodingFormat: 'text/plain', contentSize: Buffer.byteLength(`txt ${id}`),
      fingerprint: sha(`txt ${id}`), description: '', author: owner, dateCreated: '2026-03-01T00:00:00.000Z', dateModified: '2026-03-01T00:00:00.000Z', mentions: []
    });
    // jim's own unsealed vault, molly's unsealed vault, and molly's sealed one.
    for (const [owner, id, name] of [['jim', 'j1', 'mine.txt'], ['molly', 'm1', 'hers.txt']] as const) {
      await fs.outputJson(storeMetaPath(pagesDir, owner, 'default'), { kind: 'default', encrypt: false });
      await fs.outputJson(storeFileIndexPath(pagesDir, owner, 'default'), { version: 1, files: { [id]: vaultEntry(owner, id, name) } });
      await fs.outputFile(path.join(privateStoreAttachmentsDir(pagesDir, owner, 'default'), `${id}.txt`), `txt ${id}`);
    }
    await fs.outputJson(storeMetaPath(pagesDir, 'molly', 'capture'), { kind: 'capture', encrypt: true, dekWrap: { iv: 'a', tag: 'b', ct: 'c' } });
    await fs.outputFile(path.join(privateStoreAttachmentsDir(pagesDir, 'molly', 'capture'), 'sealed-1.jpg'), Buffer.alloc(300));
    await fs.outputFile(storeFileIndexPath(pagesDir, 'molly', 'capture'), 'ciphertext');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await fs.remove(tmp);
  });

  test('copies the pool to the planned names with legacyId, the bytes and the mapped owner as identity @id', async () => {
    const files = await open();
    const report = await files.copyLegacyFiles(OPERATOR);

    expect(report.failed).toEqual([]);
    expect(report.copied).toBe(6); // 5 pool files and jim's own vault file
    const pub = await recordsIn(pagesDir);
    expect(pub.map((r) => r.title)).toEqual(['map.txt', 'other.txt', 'route-001.txt', 'route-002.txt', 'route.txt']);
    const byTitle = Object.fromEntries(pub.map((r) => [r.title, r]));
    expect(byTitle['route.txt'].meta.legacyId).toBe('r1');
    expect(byTitle['route-001.txt'].meta.legacyId).toBe('r2');
    expect(byTitle['route-002.txt'].meta.legacyId).toBe('r3');
    expect(byTitle['route-002.txt'].bytes?.toString()).toBe('txt r3');
    // The owner is the planned owner, never the operator running the command.
    expect(byTitle['route-002.txt'].meta.author).toBe(MOLLY_ID);
    expect(byTitle['map.txt'].meta.author).toBe(MOLLY_ID);
    expect(byTitle['route.txt'].meta.author).toBe(JIM_ID);
    // The unknown uploader maps to the configured default owner.
    expect(byTitle['route-001.txt'].meta.author).toBe(JIM_ID);
    // jim's own vault keeps its file in that vault.
    const vault = await recordsIn(path.dirname(privatePageFilePath(pagesDir, 'jim', 'x', 'default')));
    expect(vault.map((r) => r.title)).toContain('mine.txt');
  });

  test('a second run copies nothing', async () => {
    const files = await open();
    await files.copyLegacyFiles(OPERATOR);
    const second = await (await open()).copyLegacyFiles(OPERATOR);
    expect(second.copied).toBe(0);
    expect(second.alreadyCopied).toBe(6);
    expect((await recordsIn(pagesDir)).length).toBe(5);
  });

  test('a file that failed is the only one the next run copies', async () => {
    const files = await open();
    const pages = (files as unknown as { engine: { getManager(n: string): PageManager } }).engine.getManager('PageManager');
    const real = pages.saveFileRecord.bind(pages);
    let calls = 0;
    vi.spyOn(pages, 'saveFileRecord').mockImplementation(async (input, ctx) => {
      if (++calls === 3) throw new Error('disk full');
      return real(input, ctx);
    });
    const first = await files.copyLegacyFiles(OPERATOR);
    expect(first.failed).toHaveLength(1);
    expect(first.failed[0]!.reason).toContain('disk full');
    expect(first.copied).toBe(5);

    const second = await (await open()).copyLegacyFiles(OPERATOR);
    expect(second.copied).toBe(1);
    expect(second.alreadyCopied).toBe(5);
    expect(second.failed).toEqual([]);
  });

  test('a record whose bytes are missing is written again', async () => {
    await (await open()).copyLegacyFiles(OPERATOR);
    const [rec] = (await fs.readdir(pagesDir)).filter((n) => n.endsWith('.file'));
    await fs.remove(path.join(pagesDir, rec.replace(/\.file$/, '.bin')));
    const second = await (await open()).copyLegacyFiles(OPERATOR);
    expect(second.copied).toBe(1);
    expect((await recordsIn(pagesDir)).every((r) => r.bytes !== null)).toBe(true);
  });

  test('originals keep their bytes and modification times', async () => {
    const before = await snapshot(path.join(slow, 'attachments'));
    const vaultBefore = await snapshot(path.join(pagesDir, 'vaults'));
    await (await open()).copyLegacyFiles(OPERATOR);
    expect(await snapshot(path.join(slow, 'attachments'))).toEqual(before);
    const vaultAfter = await snapshot(path.join(pagesDir, 'vaults'));
    for (const [k, v] of Object.entries(vaultBefore)) expect(vaultAfter[k]).toBe(v);
  });

  test('another person\'s vault and a sealed vault are skipped and listed, and the public place holds nothing of them', async () => {
    const report = await (await open()).copyLegacyFiles(OPERATOR);
    expect(report.skipped).toEqual(expect.arrayContaining([
      { owner: 'molly', vault: 'default', files: 1, bytes: Buffer.byteLength('txt m1'), reason: 'another person\'s vault' },
      { owner: 'molly', vault: 'capture', files: 1, bytes: 300, reason: 'sealed, no key' }
    ]));
    expect(report.skipped).toHaveLength(2);
    expect(report.readyToSwitch).toBe(false);
    const pub = await recordsIn(pagesDir);
    expect(pub.map((r) => r.title)).not.toContain('hers.txt');
    expect(pub.map((r) => r.title)).not.toContain('mine.txt');
    expect(JSON.stringify(pub.map((r) => r.meta))).not.toContain('m1');
  });

  test('the site setting is still legacy afterwards', async () => {
    await (await open()).copyLegacyFiles(OPERATOR);
    const again = await FileManager.openForOperator();
    expect(again.filesAreRecords()).toBe(false);
    const custom = await fs.readJson(path.join(fast, 'config', 'app-custom-config.json'));
    expect(custom['ngdpbase.files.storage']).toBeUndefined();
  });

  test('a planned owner with no account stops the run before the first write', async () => {
    await fs.remove(path.join(fast, 'persons', `${MOLLY_ID.slice(9)}.json`));
    const before = await snapshot(tmp);
    await expect((await open()).copyLegacyFiles(OPERATOR)).rejects.toThrow(/owner-map.*molly|molly.*owner-map/s);
    expect(await snapshot(tmp)).toEqual(before);
  });

  test('a record already holding the same name and bytes gains the legacyId, and a different legacyId fails the file', async () => {
    const { writeFileRecord } = await import('../../utils/fileRecords');
    const { PLAIN_FILE_IO } = await import('../../utils/privateStoreFiles');
    await fs.ensureDir(pagesDir);
    const mine = await writeFileRecord(pagesDir, PLAIN_FILE_IO, 'utf-8', { name: 'other.txt', bytes: Buffer.from('txt x2'), encodingFormat: 'text/plain', metadata: { author: JIM_ID } });
    await writeFileRecord(pagesDir, PLAIN_FILE_IO, 'utf-8', { name: 'map.txt', bytes: Buffer.from('txt x1'), encodingFormat: 'text/plain', metadata: { author: MOLLY_ID, legacyId: 'elsewhere' } });
    const report = await (await open()).copyLegacyFiles(OPERATOR);
    expect(report.failed.map((f) => f.file)).toEqual(['map.txt']);
    const held = await recordsIn(pagesDir);
    expect(held.filter((r) => r.title === 'other.txt')).toHaveLength(1);
    expect(held.find((r) => r.meta.uuid === mine.uuid).meta.legacyId).toBe('x2');
    const next = await (await open()).copyLegacyFiles(OPERATOR);
    expect(next.copied).toBe(0);
  });

  test('the run is audited by the operator at its start and its end, with counts and never a file name', async () => {
    await (await open()).copyLegacyFiles(OPERATOR);
    const events = audit.filter((e) => e.eventType === 'file-migration-copy');
    expect(events.map((e) => (e.metadata as Record<string, unknown>).phase)).toEqual(['start', 'end']);
    for (const e of events) {
      expect(e.user).toBe('jim');
      expect(JSON.stringify(e)).not.toMatch(/route|map\.txt|mine|other/);
    }
    expect((events[1].metadata as Record<string, unknown>).copied).toBe(6);
  });

  test('--dry reports what it would copy and writes nothing', async () => {
    const before = await snapshot(tmp);
    const report = await (await open()).copyLegacyFiles(OPERATOR, { dry: true });
    expect(report.copied).toBe(0);
    expect(report.planned).toBe(6);
    expect(await snapshot(tmp)).toEqual(before);
  });

  test('refuses a context that is not the operator\'s', async () => {
    const request = { username: 'jim', isAuthenticated: true, roles: ['admin'] };
    await expect((await open()).copyLegacyFiles(request)).rejects.toThrow(/operator command only/);
  });
});
