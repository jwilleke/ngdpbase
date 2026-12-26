/**
 * Whether the store a page lives in is encrypted on disk (#3098, epic #3064),
 * for the page view's badge and the Page Information dialog.
 *
 * The three words are the ones /my/vaults and /admin/stores use (#3089):
 * Encrypted, Not encrypted, Needs attention. A vault's state is
 * {@link readVaultSealState}'s, the same call {@link listVaultStatuses} makes,
 * and a state that cannot be read is Needs attention, never Encrypted. A
 * shared folder is judged by its own store.json (it has no kind to be sealed
 * by): `encrypt: true` is Encrypted, a readable file saying otherwise or no
 * file is Not encrypted, and a file that cannot be read is Needs attention.
 *
 * Only store.json is read, never a page. The caller decides whether the viewer
 * may read the page before it asks: this answers nothing about who may.
 */

import fs from 'fs-extra';
import { readVaultSealState } from './privateStoreMeta.js';
import {
  isSharedFolderOwner,
  parsePrivatePageName,
  storeMetaPath,
  type PrivateStoreLayout
} from './privateStorePath.js';

export type StoreType = 'vault' | 'shared-folder';
export type StoreEncryption = 'encrypted' | 'not-encrypted' | 'needs-attention';

export interface StoreEncryptionStatus {
  storeType: StoreType;
  store: string;
  status: StoreEncryption;
  /** The badge's words. */
  label: 'Encrypted' | 'Not encrypted' | 'Needs attention';
  /** Where Needs attention can be fixed by this viewer, else null. */
  link: string | null;
}

const LABELS: Record<StoreEncryption, StoreEncryptionStatus['label']> = {
  encrypted: 'Encrypted',
  'not-encrypted': 'Not encrypted',
  'needs-attention': 'Needs attention'
};

/** The viewer, as far as the badge's link is concerned. */
export interface StoreViewer {
  username?: string;
  /** May open the admin shared-folders view. */
  mayOpenAdminView: boolean;
}

async function sharedFolderStatus(pagesDirectory: string, owner: string, store: string, layout: PrivateStoreLayout): Promise<StoreEncryption> {
  let text: string;
  try {
    text = await fs.readFile(storeMetaPath(pagesDirectory, owner, store, layout), 'utf8');
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'not-encrypted' : 'needs-attention';
  }
  try {
    const parsed = JSON.parse(text) as { encrypt?: unknown } | null;
    if (parsed === null || typeof parsed !== 'object') return 'needs-attention';
    return parsed.encrypt === true ? 'encrypted' : 'not-encrypted';
  } catch {
    return 'needs-attention';
  }
}

/**
 * The status of the store `pageName` lives in, or null when it is not a vault
 * or shared-folder page. Never throws.
 */
export async function storeEncryptionStatus(
  pageName: string,
  where: { pagesDirectory: string; layout: PrivateStoreLayout },
  viewer: StoreViewer
): Promise<StoreEncryptionStatus | null> {
  const parsed = parsePrivatePageName(pageName);
  if (!parsed) return null;
  const shared = isSharedFolderOwner(parsed.owner);
  let status: StoreEncryption;
  if (shared) {
    status = await sharedFolderStatus(where.pagesDirectory, parsed.owner, parsed.store, where.layout);
  } else {
    // A state that cannot be read is never shown as encrypted or as plain.
    const state = (await readVaultSealState(where.pagesDirectory, parsed.owner, parsed.store, where.layout).catch(() => null))?.state;
    status = state === 'sealed' ? 'encrypted' : state === 'plain' ? 'not-encrypted' : 'needs-attention';
  }
  let link: string | null = null;
  if (status === 'needs-attention') {
    if (shared) link = viewer.mayOpenAdminView ? '/admin/shared-folders' : null;
    else link = viewer.username && viewer.username === parsed.owner ? `/stores/${encodeURIComponent(parsed.store)}` : null;
  }
  return { storeType: shared ? 'shared-folder' : 'vault', store: parsed.store, status, label: LABELS[status], link };
}
