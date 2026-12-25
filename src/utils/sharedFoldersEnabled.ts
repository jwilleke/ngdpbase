/**
 * Whether this site uses shared folders (#3066): `ngdpbase.shared-folders.enabled`.
 * On unless the site sets it to false, so a site that never set it keeps its
 * folders. Off: no shipped folder is made, none is made by hand, none is
 * listed or opened, and nothing asks for the shared folders' recovery words
 * or key. An admin can still remove the folders there are.
 *
 * Read at use, from the configuration, so every caller (the manager, the
 * banner, the backup reminder, the pages) gives the same answer.
 */
export const SHARED_FOLDERS_ENABLED_KEY = 'ngdpbase.shared-folders.enabled';

type EngineLike = { getManager: (name: string) => unknown };

/** The setting as a boolean: false for `false` or the text "false", true otherwise. */
export function sharedFoldersEnabled(engine: EngineLike): boolean {
  const config = engine.getManager('ConfigurationManager') as { getProperty?(key: string, fallback: unknown): unknown } | null;
  const value = config?.getProperty?.(SHARED_FOLDERS_ENABLED_KEY, true);
  if (typeof value === 'string') return value.trim().toLowerCase() !== 'false';
  return value !== false;
}
