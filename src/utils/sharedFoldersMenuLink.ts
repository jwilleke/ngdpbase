import { sharedFoldersEnabled } from './sharedFoldersEnabled.js';
import type { PermissionSubject } from '../managers/UserManager.js';

type EngineLike = { getManager: (name: string) => unknown };
type FolderLister = { foldersReadableBy?(ctx: PermissionSubject): Promise<string[]> };

/**
 * Whether the signed-in menu links to /shared (#3075): the site uses shared
 * folders (asked first, so the link stays hidden when the setting is off even
 * if empty folders remain on disk), the reader is signed in, and the reader
 * may open at least one folder: the same list /shared shows. A failure to
 * answer hides the link; it never breaks the page it decorates.
 */
export async function showSharedFoldersLink(engine: EngineLike, subject: PermissionSubject | null | undefined): Promise<boolean> {
  if (!sharedFoldersEnabled(engine)) return false;
  if (!subject?.isAuthenticated) return false;
  try {
    const folders = engine.getManager('SharedFolderManager') as FolderLister | null;
    return ((await folders?.foldersReadableBy?.(subject)) ?? []).length > 0;
  } catch {
    return false;
  }
}
