/**
 * The encryption status of the store a page lives in (#3098, epic #3064):
 * Encrypted, Not encrypted or Needs attention, in the words /my/vaults and
 * /admin/stores use (#3089). Only store.json is read, never page content, and
 * a store.json that cannot be read is never shown as Encrypted.
 */

import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { storeEncryptionStatus } from '../storeEncryptionStatus';
import {
  SHARED_FOLDER_OWNER,
  privateStoreRoot,
  resolvePrivateStoreLayout,
  storeMetaPath
} from '../privateStorePath';

const layout = resolvePrivateStoreLayout({ sealedVaults: ['vault'] });
const OWNER = { username: 'molly', mayOpenAdminView: false };
const ADMIN = { username: 'root', mayOpenAdminView: true };

describe('storeEncryptionStatus (#3098)', () => {
  let pagesDir: string;
  beforeEach(async () => {
    pagesDir = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'store-enc-status-')), 'pages');
  });
  afterEach(async () => {
    await fs.remove(path.dirname(pagesDir));
  });

  async function writeMeta(owner: string, store: string, body: string): Promise<void> {
    const file = storeMetaPath(pagesDir, owner, store, layout);
    await fs.ensureDir(path.dirname(file));
    await fs.writeFile(file, body);
  }
  const statusOf = (name: string, viewer = OWNER) => storeEncryptionStatus(name, { pagesDirectory: pagesDir, layout }, viewer);

  test('an ordinary page has no store status', async () => {
    expect(await statusOf('Main')).toBeNull();
    expect(await statusOf('vaults/molly/default')).toBeNull();
  });

  test('a vault page in an encrypted vault is Encrypted, with no link', async () => {
    await writeMeta('molly', 'default', JSON.stringify({ kind: 'default', encrypt: true }));
    expect(await statusOf('vaults/molly/default/Diary')).toEqual({
      storeType: 'vault', store: 'default', status: 'encrypted', label: 'Encrypted', link: null
    });
  });

  test('a vault page in a plain vault of a plain kind is Not encrypted', async () => {
    await writeMeta('molly', 'default', JSON.stringify({ kind: 'default', encrypt: false }));
    expect(await statusOf('vaults/molly/default/Diary')).toMatchObject({ storeType: 'vault', status: 'not-encrypted', label: 'Not encrypted', link: null });
  });

  test('a vault of a plain kind with no store.json at all is Not encrypted', async () => {
    await fs.ensureDir(privateStoreRoot(pagesDir, 'molly', 'default', layout));
    expect(await statusOf('vaults/molly/default/Diary')).toMatchObject({ status: 'not-encrypted' });
  });

  test('a sealed kind that was never opened needs attention, linked to its owner\'s vault door', async () => {
    await fs.ensureDir(privateStoreRoot(pagesDir, 'molly', 'vault', layout));
    expect(await statusOf('vaults/molly/vault/Diary')).toEqual({
      storeType: 'vault', store: 'vault', status: 'needs-attention', label: 'Needs attention', link: '/stores/vault'
    });
  });

  test('a sealed kind whose store.json is not sealed needs attention', async () => {
    await writeMeta('molly', 'vault', JSON.stringify({ kind: 'vault', encrypt: false }));
    expect(await statusOf('vaults/molly/vault/Diary')).toMatchObject({ status: 'needs-attention', link: '/stores/vault' });
  });

  test('an unreadable store.json is Needs attention, never Encrypted, and never throws (plain kind)', async () => {
    await writeMeta('molly', 'default', '{ this is not json');
    expect(await statusOf('vaults/molly/default/Diary')).toMatchObject({ status: 'needs-attention', label: 'Needs attention' });
  });

  test('an unreadable store.json is Needs attention under a sealed kind too', async () => {
    await writeMeta('molly', 'vault', '\u0000\u0001garbage');
    expect(await statusOf('vaults/molly/vault/Diary')).toMatchObject({ status: 'needs-attention' });
  });

  test('someone other than the owner sees Needs attention with no link to a vault door that is not theirs', async () => {
    await writeMeta('molly', 'vault', JSON.stringify({ kind: 'vault', encrypt: false }));
    expect(await statusOf('vaults/molly/vault/Diary', ADMIN)).toMatchObject({ status: 'needs-attention', link: null });
  });

  test('a shared-folder page in an encrypted folder is Encrypted', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'team', JSON.stringify({ encrypt: true }));
    expect(await statusOf('shared/team/Plan')).toEqual({
      storeType: 'shared-folder', store: 'team', status: 'encrypted', label: 'Encrypted', link: null
    });
  });

  test('a shared-folder page in a folder whose store.json says it is not encrypted is Not encrypted', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'team', JSON.stringify({ encrypt: false }));
    expect(await statusOf('shared/team/Plan')).toMatchObject({ storeType: 'shared-folder', status: 'not-encrypted' });
  });

  test('a shared folder named like a sealed vault kind is judged by its own store.json, not the kind', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'vault', JSON.stringify({ encrypt: true }));
    expect(await statusOf('shared/vault/Plan')).toMatchObject({ status: 'encrypted' });
  });

  test('a shared folder with an unreadable store.json is Needs attention, never Encrypted', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'team', '{ nope');
    expect(await statusOf('shared/team/Plan')).toMatchObject({ status: 'needs-attention' });
  });

  test('Needs attention on a shared-folder page links to the admin shared-folders view for an admin', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'team', '{ nope');
    expect(await statusOf('shared/team/Plan', ADMIN)).toMatchObject({ status: 'needs-attention', link: '/admin/shared-folders' });
  });

  test('Needs attention on a shared-folder page has no link for a non-admin, who would only meet a 403', async () => {
    await writeMeta(SHARED_FOLDER_OWNER, 'team', '{ nope');
    expect(await statusOf('shared/team/Plan', OWNER)).toMatchObject({ status: 'needs-attention', link: null });
  });
});
