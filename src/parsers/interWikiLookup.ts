/**
 * The one InterWiki site lookup (#2950).
 *
 * A prefix is looked up by the exact name, then by comparing every configured
 * name lowercased. When two names differ only by case, the exact match wins,
 * then the first in configuration order. Site names stay stored as configured.
 *
 * `ngdpbase.interwiki.options.caseSensitive` (default `false`) turns the second
 * step off: `true` means exact match only.
 */

/**
 * Find an InterWiki site by prefix.
 * @param sites - configured sites, keyed by name as configured
 * @param name - the prefix as a page author typed it
 * @param caseSensitive - true to match the exact name only (default false)
 * @returns the site's configuration, or undefined when no site matches
 */
export function findInterWikiSite<T>(
  sites: ReadonlyMap<string, T>,
  name: string,
  caseSensitive: boolean = false
): T | undefined {
  if (sites.has(name)) {
    return sites.get(name);
  }
  if (caseSensitive) {
    return undefined;
  }
  const lowerName = name.toLowerCase();
  for (const [siteName, siteConfig] of sites) {
    if (siteName.toLowerCase() === lowerName) {
      return siteConfig;
    }
  }
  return undefined;
}

/**
 * Whether `ngdpbase.interwiki.options` asks for exact-name matching.
 * Anything but `caseSensitive: true` means case-insensitive, the shipped default.
 * @param options - the value of `ngdpbase.interwiki.options`
 */
export function interWikiCaseSensitive(options: unknown): boolean {
  return typeof options === 'object' && options !== null &&
    (options as { caseSensitive?: unknown }).caseSensitive === true;
}
