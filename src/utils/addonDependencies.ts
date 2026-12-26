/**
 * How an add-on names the other add-ons it needs (#2002).
 *
 * `dependencies` and `optionalDependencies` are either a list of slugs, which
 * means any version of each, or an object of slug to semver range:
 * `{ "accommodation": "^1" }`. The range is checked against the dependency's
 * installed version when add-ons load.
 */

import semver from 'semver';

/** What an add-on's module may declare for `dependencies` and `optionalDependencies`. */
export type AddonDependencies = string[] | Record<string, string>;

/** One declared dependency: the add-on's slug, and its range when the declaration gave one. */
export interface DependencyEntry {
  slug: string;
  /** Undefined for a plain slug. Anything else is checked as a semver range, whatever its type. */
  range?: unknown;
}

/**
 * The entries of a declaration in either form. Anything that is neither a
 * list nor an object, and any list member that is not a string, is ignored:
 * an add-on's module is code we do not control, and this never throws.
 */
export function dependencyEntries(declared: unknown): DependencyEntry[] {
  try {
    if (Array.isArray(declared)) {
      return declared.filter((slug): slug is string => typeof slug === 'string').map(slug => ({ slug }));
    }
    if (declared !== null && typeof declared === 'object') {
      return Object.entries(declared as Record<string, unknown>).map(([slug, range]) => ({ slug, range }));
    }
  } catch {
    // a getter or Proxy that throws: an unreadable declaration declares nothing
  }
  return [];
}

/** A declared range as text, whatever its type: a module is code we do not control. */
function rangeText(range: unknown): string {
  if (typeof range === 'string') return clip(range);
  try {
    return clip(JSON.stringify(range) ?? typeof range);
  } catch {
    return typeof range; // circular, BigInt, or a toJSON that throws
  }
}

const MAX_TEXT = 100;

/** A declared value as one short line: control characters become spaces, and a long one is cut. It reaches logs, notifications and /admin/addons. */
function clip(text: string): string {
  // eslint-disable-next-line no-control-regex
  const line = text.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return line.length > MAX_TEXT ? `${line.slice(0, MAX_TEXT)}...` : line;
}

/** "accommodation ^1" for a ranged dependency, "accommodation" for a plain one. */
export function formatDependency(entry: DependencyEntry): string {
  return entry.range === undefined ? entry.slug : `${clip(entry.slug)} ${rangeText(entry.range)}`;
}

/**
 * Why a dependency is not met, or null when it is. A plain slug is always met
 * here: whether it is installed and enabled is the load order's concern.
 *
 * @param entry - The declared dependency
 * @param installed - The dependency's installed version, when it has one
 * @param present - Whether the dependency is installed at all; when it is not,
 *   only the range is checked, and a missing dependency stays the load order's error
 */
export function dependencyProblem(entry: DependencyEntry, installed: string | undefined, present: boolean): string | null {
  if (entry.range === undefined) return null;
  const range = entry.range;
  const slug = clip(entry.slug);
  if (typeof range !== 'string' || semver.validRange(range) === null) {
    return `declares '${rangeText(range)}' as the version range of ${slug}, which is not a valid semver range`;
  }
  if (!present) return null;
  if (typeof installed !== 'string' || installed === '') return `needs ${slug} ${rangeText(range)}, but ${slug} declares no version`;
  if (semver.valid(installed) === null) {
    return `needs ${slug} ${rangeText(range)}, but its installed version '${clip(installed)}' is not a valid version`;
  }
  return semver.satisfies(installed, range) ? null : `needs ${slug} ${rangeText(range)}, found ${installed}`;
}
