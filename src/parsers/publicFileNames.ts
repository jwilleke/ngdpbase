/**
 * The public files a bracket link may name (#1854, #3231), shared by the two
 * renderers that build links: LinkParserHandler (text) and DOMLinkHandler
 * (the page render).
 *
 * One FileManager read answers every name on a page. Only the public place is
 * searched: a page never resolves a name to a vault file, so a public page
 * reads the same for a vault member as for anyone, and leaks no vault file's
 * name. A file in a vault is linked by its id. Names are NFC-normalised, case
 * kept, so a macOS NFD file name matches the name typed.
 *
 * The render depends on the file and attachment topics whenever the lookup
 * runs, so a cached page picks up an upload, a delete or a move.
 */
import logger from '../utils/logger.js';
import { ATTACHMENT_DATA_TOPIC, FILE_DATA_TOPIC } from '../cache/CacheDependencies.js';
import type CacheDependencies from '../cache/CacheDependencies.js';
import type { ActorContext } from '../context/ActorContext.js';

/** The part of FileManager a link by file name needs. */
interface FileLookup {
  list(ctx: ActorContext, filter?: { place?: { kind: 'public' } }): Promise<Array<{ id: string; filename: string }>>;
}

/** What a renderer's context may carry, in the shapes the renderers are called with. */
interface RenderContextLike {
  cacheDependencies?: CacheDependencies | null;
  userContext?: unknown;
  wikiContext?: { userContext?: unknown } | null;
  pageContext?: { userContext?: unknown } | null;
}

/** Whether a link target can be a file name: it has an extension dot. */
export function looksLikeFileName(name: string): boolean {
  return name.includes('.');
}

/**
 * Public file names to ids for the reader in `context`, or null when the
 * engine has no FileManager. A failed read is logged and gives an empty map,
 * so the links stay red as before.
 */
export async function resolvePublicFileNames(
  engine: { getManager?: (name: string) => unknown } | null | undefined,
  context: object | null | undefined
): Promise<Map<string, string> | null> {
  const fileManager = engine?.getManager?.('FileManager') as FileLookup | null | undefined;
  if (!fileManager) return null;
  const ctx = (context ?? {}) as RenderContextLike;
  ctx.cacheDependencies?.dependsOn(FILE_DATA_TOPIC);
  ctx.cacheDependencies?.dependsOn(ATTACHMENT_DATA_TOPIC);
  const reader = (ctx.wikiContext?.userContext ?? ctx.pageContext?.userContext ?? ctx.userContext ?? null) as ActorContext;
  const found = new Map<string, string>();
  try {
    for (const f of await fileManager.list(reader, { place: { kind: 'public' } })) {
      const name = f.filename.normalize('NFC');
      if (!found.has(name)) found.set(name, f.id);
    }
  } catch (error) {
    logger.warn(`File names not resolved: ${(error as Error).message}`);
  }
  return found;
}
