import { showSharedFoldersLink } from './sharedFoldersMenuLink.js';

type EngineLike = { getManager: (name: string) => unknown };
type Subject = {
  username?: string;
  isAuthenticated?: boolean;
  viaProxy?: unknown;
} | null | undefined;
type StoreLister = { listOwnStoreIds?(ctx: NonNullable<Subject>): Promise<string[]> };

/**
 * Whether the left menu shows its one "My Private Pages" entry, linking to
 * /my/vaults (#3479). Shown to a signed-in person who has at least one vault
 * of their own, or who may open at least one shared folder (the same question
 * the "Shared folders" menu link asks). Hidden for anonymous visitors, for a
 * person with neither, and while the session acts for someone else. A failure
 * to answer hides the entry; it never breaks the page it decorates.
 */
export async function showMyPrivatePagesLink(engine: EngineLike, subject: Subject): Promise<boolean> {
  if (!subject?.isAuthenticated || !subject.username) return false;
  if (subject.viaProxy) return false;
  try {
    const pages = engine.getManager('PageManager') as StoreLister | null;
    if (((await pages?.listOwnStoreIds?.(subject)) ?? []).length > 0) return true;
  } catch {
    // fall through to the shared folders question
  }
  try {
    return await showSharedFoldersLink(engine, subject as Parameters<typeof showSharedFoldersLink>[1]);
  } catch {
    return false;
  }
}
