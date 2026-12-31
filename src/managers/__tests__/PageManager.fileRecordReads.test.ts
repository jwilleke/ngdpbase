/**
 * #3276, follow-ups from the review of #3303:
 * - `getFileRecord` reads the record's front matter once, from the read that
 *   located it, and reads the bytes only after the walk allowed the caller;
 * - `hasFileRecord` answers without touching storage while
 *   `ngdpbase.files.storage` is `legacy`, so a caller that asks it before every
 *   edit or delete button (AttachmentManager.decideAsRecord) costs nothing then.
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import fs from 'fs-extra';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext => (markSubject({ username, roles, isAuthenticated: true })) as never;
const ADMIN = markSubject({ username: 'admin', isAuthenticated: true }) as never;
const EVE = user('eve', ['rd']);
const NOBODY = user('nora', []);
const BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe, 0x80]);
const POLICIES = [{
  id: 'r', name: 'r', priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: 'rd' }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: ['page-read', 'asset-read']
}];

describe('PageManager file record reads (#3276)', () => {
  let site: RecordSite;
  /** Reads of a `.file` or `.bin` path since the spy was set. */
  let reads: string[];

  beforeEach(async () => {
    site = await recordSite(POLICIES);
    reads = [];
    const real = fs.readFile.bind(fs) as (...a: unknown[]) => Promise<unknown>;
    vi.spyOn(fs, 'readFile').mockImplementation(((file: unknown, ...rest: unknown[]) => {
      if (typeof file === 'string' && /\.(file|bin)$/.test(file)) reads.push(file.slice(file.lastIndexOf('.')));
      return real(file, ...rest);
    }));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await site.close();
  });

  const save = () => site.pm.saveFileRecord({ name: 'Lease.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general' } }, ADMIN);

  test('getFileRecord reads the record once and its bytes once', async () => {
    const saved = await save();
    reads.length = 0;
    const back = await site.pm.getFileRecord(saved.uuid, EVE);
    expect(Buffer.compare(back!.bytes, BYTES)).toBe(0);
    expect(back!.metadata.title).toBe('Lease.pdf');
    expect(reads.sort()).toEqual(['.bin', '.file']);
  });

  test('a caller the walk refuses reads the record and never the bytes', async () => {
    const saved = await save();
    reads.length = 0;
    expect(await site.pm.getFileRecord(saved.uuid, NOBODY)).toBeNull();
    expect(reads).toEqual(['.file']);
  });

  test('hasFileRecord says yes for a record while the flag is records', async () => {
    const saved = await save();
    expect(await site.pm.hasFileRecord(saved.uuid, ADMIN)).toBe(true);
  });

  test('hasFileRecord touches no storage and says no while the flag is legacy', async () => {
    const saved = await save();
    (site.managers.ConfigurationManager as { getProperty: (k: string, d: unknown) => unknown }).getProperty = (k: string, d: unknown) => (k === 'ngdpbase.files.storage' ? 'legacy' : d);
    reads.length = 0;
    expect(await site.pm.hasFileRecord(saved.uuid, ADMIN)).toBe(false);
    expect(reads).toEqual([]);
  });
});
