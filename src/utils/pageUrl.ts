/**
 * The URL of a page, and of an action on it (#1456, epic #1454).
 *
 * `/view/…` serves public pages only. A private page, named
 * `vaults/{owner}/{store}/{title}`, lives at `/vaults/{owner}/{store}/{title}`,
 * and every action on it lives under that path. This is the one place that
 * turns a page name into a link, so routes, views and redirects agree.
 * It holds no data and reads no config.
 */

import { isUuid } from '../types/guards.js';
import { isSharedFolderOwner, parsePrivatePageName, PRIVATE_URL_SEGMENT, SHARED_URL_SEGMENT } from './privateStorePath.js';

/** The page actions that have a URL of their own. */
export type PageAction = 'view' | 'edit' | 'save' | 'delete' | 'history' | 'diff';

/**
 * The URL for `action` on the page named `pageName`.
 *
 * @example pageUrl('Main') === '/view/Main'
 * @example pageUrl('vaults/jim/default/Diary', 'edit') === '/vaults/jim/default/Diary/edit'
 * @example pageUrl('shared/default/Minutes') === '/shared/default/Minutes' (#2125)
 */
export function pageUrl(pageName: string, action: PageAction = 'view'): string {
  const name = parsePrivatePageName(pageName);
  if (!name) return `/${action}/${encodeURIComponent(pageName)}`;
  const parts = isSharedFolderOwner(name.owner)
    ? [SHARED_URL_SEGMENT, name.store, name.title]
    : [PRIVATE_URL_SEGMENT, name.owner, name.store, name.title];
  const base = ['', ...parts].map(encodeURIComponent).join('/');
  return action === 'view' ? base : `${base}/${action}`;
}

/** A public file's search name is `files/{uuid}` (see `fileSearchKey` in fileRecords); kept here so this module reads no file code. */
const FILE_KEY_PREFIX = 'files/';

/**
 * The link a search hit carries (#3308). A hit the indexer marked `kind: 'file'`
 * opens the file at `/view/files/{uuid}`: the uuid is the one in a public file's
 * `files/{uuid}` name, or the `uuid` a vault hit carries. Any other hit, and a
 * marked one with no usable uuid, links as its page name does.
 *
 * @example hitUrl({ name: 'files/3f2b8c1e-5d4a-4e7b-9a6c-1d2e3f4a5b6c', kind: 'file' }) === '/view/files/3f2b8c1e-5d4a-4e7b-9a6c-1d2e3f4a5b6c'
 * @example hitUrl({ name: 'Main' }) === '/view/Main'
 */
export function hitUrl(hit: { name: string; kind?: unknown; uuid?: unknown }): string {
  if (hit.kind === 'file') {
    const fromName = hit.name.startsWith(FILE_KEY_PREFIX) ? hit.name.slice(FILE_KEY_PREFIX.length) : undefined;
    const uuid = isUuid(fromName) ? fromName : hit.uuid;
    if (isUuid(uuid)) return `/view/files/${uuid}`;
  }
  return pageUrl(hit.name);
}
