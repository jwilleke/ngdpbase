/**
 * #3274: the rename and edit check for a file that is a record is the page
 * door's walk, asked `asset-edit` (and `asset-delete` for the delete button).
 * No file-only rule is left for a record: not the uploader's exception to a
 * missing asset-delete, and not an asset-delete stand-in for an edit.
 *
 * A legacy id (a content hash in the shared pool) keeps the legacy rule.
 * What this slice cannot move is rename's EXECUTION on a record: renaming
 * writes through the attachment provider, which holds no records until
 * `ngdpbase.files.storage` is switched on (slice 4, #3275).
 */
vi.unmock('../PageManager');
vi.unmock('../../providers/VersioningFileProvider');
vi.unmock('../../providers/FileSystemProvider');
vi.unmock('../VersioningFileProvider');
vi.unmock('../FileSystemProvider');

import AttachmentManager from '../AttachmentManager';
import { recordSite, type RecordSite } from '../../__tests__/__fixtures__/recordSite';
import type { ActorContext } from '../../context/ActorContext';
import { markSubject } from '../../context/coreMint';

const user = (username: string, roles: string[]): ActorContext =>
  (markSubject({ username, roles, isAuthenticated: true, privateStoreHandle: `${username}-sid` })) as never;
const BYTES = Buffer.from([1, 2, 3, 4]);
const STORE = 'photos';
const place = { owner: 'molly', store: STORE };

const pair = (id: string, role: string, verbs: string[]) => ({
  id, name: id, priority: 50, effect: 'allow',
  subjects: [{ type: 'role', value: role }],
  resources: [{ type: 'page', pattern: '*' }],
  actions: verbs.flatMap(v => [`page-${v}`, `asset-${v}`])
});
const POLICIES = [
  pair('r', 'rd', ['read']),
  pair('w', 'wr', ['read', 'edit']),
  // Holds asset-delete and not asset-edit: the legacy rename rule would have let this role rename in the pool.
  { ...pair('d', 'dl', ['read']), actions: ['page-read', 'asset-read', 'asset-delete', 'page-delete'] },
  {
    id: 'vo', name: 'vo', priority: 50, effect: 'allow',
    subjects: [{ type: 'role', value: 'vault-owner' }],
    resources: [{ type: 'vault', pattern: '*' }],
    actions: ['page-read', 'asset-read', 'asset-edit', 'asset-delete']
  }
];

const MOLLY = user('molly', ['vault-owner', 'wr']);
const EVE_UPLOADER = user('eve', ['rd']);
const EVE_VAULT_OWNER = user('eve', ['vault-owner', 'rd']);
const DELETER = user('dina', ['dl']);
const WRITER = user('wanda', ['wr']);

describe('mayEditAttachment for a file record (#3274)', () => {
  let site: RecordSite;
  let attachments: AttachmentManager;

  beforeEach(async () => {
    site = await recordSite(POLICIES);
    attachments = new AttachmentManager(site.engine as never);
  });

  afterEach(async () => {
    await site.close();
  });

  const publicRecord = (metadata: Record<string, unknown> = {}) =>
    site.pm.saveFileRecord({ name: 'Menu.pdf', bytes: BYTES, encodingFormat: 'application/pdf', metadata: { 'system-category': 'general', ...metadata } }, markSubject({ username: 'admin', isAuthenticated: true }));

  test('a public record: asset-edit decides; the uploader of the record has no exception', async () => {
    const saved = await publicRecord({ uploadedBy: 'eve', author: 'eve' });
    expect(await attachments.mayEditAttachment(EVE_UPLOADER, saved.uuid)).toBe(false);
    expect(await attachments.mayEditAttachment(WRITER, saved.uuid)).toBe(true);
  });

  test('asset-delete in the pool no longer stands in for asset-edit on a record', async () => {
    const saved = await publicRecord();
    expect(await attachments.mayEditAttachment(DELETER, saved.uuid)).toBe(false);
    expect(await attachments.mayDeleteAttachment(DELETER, saved.uuid)).toBe(true);
  });

  test('a record in the own vault: the owner may, another vault owner may not', async () => {
    const saved = await site.pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY);
    expect(await attachments.mayEditAttachment(MOLLY, saved.uuid)).toBe(true);
    expect(await attachments.mayDeleteAttachment(MOLLY, saved.uuid)).toBe(true);
    expect(await attachments.mayEditAttachment(EVE_VAULT_OWNER, saved.uuid)).toBe(false);
    expect(await attachments.mayDeleteAttachment(EVE_VAULT_OWNER, saved.uuid)).toBe(false);
  });

  test('the answer is the walk\'s answer for every caller and record: one rule', async () => {
    const records = [
      (await publicRecord()).uuid,
      (await publicRecord({ audience: ['wanda'] })).uuid,
      (await publicRecord({ audience: ['molly'] })).uuid,
      (await site.pm.saveFileRecord({ name: 'Diary Scan.pdf', bytes: BYTES, encodingFormat: 'application/pdf', place }, MOLLY)).uuid
    ];
    for (const uuid of records) {
      for (const who of [MOLLY, EVE_UPLOADER, EVE_VAULT_OWNER, DELETER, WRITER]) {
        expect(await attachments.mayEditAttachment(who, uuid), `${who.username} edit ${uuid}`).toBe(await site.pm.mayActOnFileRecord(uuid, 'edit', who));
        expect(await attachments.mayDeleteAttachment(who, uuid), `${who.username} delete ${uuid}`).toBe(await site.pm.mayActOnFileRecord(uuid, 'delete', who));
      }
    }
  });

  test('a legacy id (a content hash) never reaches the record walk and keeps the legacy rule', async () => {
    const asked = vi.spyOn(site.pm, 'mayActOnFileRecord');
    const hash = 'a'.repeat(64);
    expect(await attachments.mayEditAttachment(WRITER, hash)).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });
});
