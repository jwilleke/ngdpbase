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
import { mediaTypeByExtension } from '../ice/fileHandling.js';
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
 * Whether a link target is a file reference (#1854): its ending is a type the
 * site accepts as an upload, any case (`[Scan.PDF]`), matched against
 * `ngdpbase.attachment.allowedtypes` the way the upload check matches it (an
 * empty list takes every type). A name with no known type (`[v1.2]`) is a
 * page name.
 */
export function namesUploadType(name: string, allowedTypes: string): boolean {
  const type = mediaTypeByExtension(name.trim());
  if (type === 'application/octet-stream') return false;
  const patterns = allowedTypes.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
  return patterns.length === 0
    || patterns.some((p) => (p.endsWith('/*') ? type.startsWith(p.slice(0, -1)) : type === p));
}

/** The upload types the site accepts, as `namesUploadType` reads them. */
export function allowedUploadTypes(engine: { getManager?: (name: string) => unknown } | null | undefined): string {
  const config = engine?.getManager?.('ConfigurationManager') as { getProperty(key: string, fallback: unknown): unknown } | null | undefined;
  const value = config?.getProperty('ngdpbase.attachment.allowedtypes', '');
  return typeof value === 'string' ? value : '';
}

/**
 * Public file names to ids for the reader in `context`, or null when the
 * engine has no FileManager or the read fails. A failed read is logged; null
 * leaves each link as the page parser drew it, never the not-found marker
 * for a file that may exist.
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
    return null;
  }
  return found;
}
