/**
 * NAS search (#1502, #2953): who may search which folder, and what a folder matches.
 *
 * One list decides, `ngdpbase.addons.elasticsearch.nas-mounts`, shipped empty.
 * An entry names a folder (`mount`) and the callers it is open to, by username
 * (`users`) and by role (`roles`), and is open only while `active` is true.
 * Nothing else grants NAS search: no permission, no policy, no role such as
 * `admin`. No entries, none active, or none naming the caller means nobody
 * searches.
 */

import type { estypes } from '@elastic/elasticsearch';

type QueryDslQueryContainer = estypes.QueryDslQueryContainer;

/** One valid `nas-mounts` entry, with its mount normalised. */
export interface NasMount {
  /** Unique name, shown in results and in the response's `shares`. */
  name: string;
  /** The folder as sist2 holds it, without leading or trailing slashes. */
  mount: string;
  roles: string[];
  users: string[];
  active: boolean;
}

export interface ParsedNasMounts {
  mounts: NasMount[];
  /** One line per ignored entry, each saying what to fix. For the startup log. */
  problems: string[];
}

/**
 * A mount without its leading and trailing slashes, so `/jims`, `jims/` and
 * `jims` compare the same. Repeated slashes collapse.
 */
export function normaliseMount(raw: string): string {
  return raw.trim().split('/').filter((segment) => segment !== '').join('/');
}

function isTextList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * The valid entries of a raw `nas-mounts` value, and a line for each that was
 * not. An entry that is not an object, has no name or mount, has a mount that
 * is only slashes (it would match every file), has an `active` that is not
 * true or false, or has `roles` or `users` that is not a list of text is
 * ignored. A name used twice drops every entry with it, so neither opens. A
 * value that is not a list is no entries.
 */
export function parseNasMounts(raw: unknown): ParsedNasMounts {
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { mounts: [], problems };
  if (!Array.isArray(raw)) {
    problems.push('nas-mounts is not a list, so NAS search is closed. Set it to a list of { name, mount, roles, users, active } entries.');
    return { mounts: [], problems };
  }

  const valid: NasMount[] = [];
  raw.forEach((item: unknown, index) => {
    const where = `nas-mounts entry ${index + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      problems.push(`${where} is not an object and is ignored. Write it as { name, mount, roles, users, active }.`);
      return;
    }
    const e = item as Record<string, unknown>;
    const label = typeof e['name'] === 'string' && e['name'] !== '' ? `${where} ("${e['name']}")` : where;
    if (typeof e['name'] !== 'string' || e['name'].trim() === '') {
      problems.push(`${where} has no name and is ignored. Give it a unique text name.`);
      return;
    }
    if (typeof e['mount'] !== 'string' || normaliseMount(e['mount']) === '') {
      problems.push(`${label} has no usable mount and is ignored. Set mount to the folder as sist2 holds it, such as /mnt/tank/jims; a bare / would match every file.`);
      return;
    }
    if (typeof e['active'] !== 'boolean') {
      problems.push(`${label} has an active that is not true or false and is ignored. Set active to true or false.`);
      return;
    }
    const roles = e['roles'] === undefined ? [] : e['roles'];
    const users = e['users'] === undefined ? [] : e['users'];
    if (!isTextList(roles) || !isTextList(users)) {
      problems.push(`${label} has roles or users that is not a list of text and is ignored. Use lists such as ["admin"].`);
      return;
    }
    valid.push({ name: e['name'], mount: normaliseMount(e['mount']), roles: [...roles], users: [...users], active: e['active'] });
  });

  const counts = new Map<string, number>();
  for (const m of valid) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  const duplicated = [...counts].filter(([, n]) => n > 1).map(([name]) => name);
  for (const name of duplicated) {
    problems.push(`nas-mounts name "${name}" is used more than once, so every entry with it is ignored. Give each entry its own name.`);
  }
  return { mounts: valid.filter((m) => !duplicated.includes(m.name)), problems };
}

/**
 * The entries a caller may search: active, and naming the caller's username in
 * `users` or one of the caller's roles in `roles`. Names are compared exactly,
 * so case and prefixes do not match, and a role never matches through `users`
 * or a username through `roles`.
 */
export function mountsFor(mounts: NasMount[], username: string, roles: string[]): NasMount[] {
  return mounts.filter((m) => m.active && (m.users.includes(username) || roles.some((role) => m.roles.some((listed) => listed === role))));
}

/**
 * The Elasticsearch filter for a set of mounts. A mount matches its own folder
 * (`path: "shared"`, the files at its top level) and everything under it
 * (`shared/...`), and not a sibling that only starts alike (`sharedx`).
 * No mounts matches nothing.
 */
export function mountFilter(mounts: NasMount[]): QueryDslQueryContainer {
  if (mounts.length === 0) return { match_none: {} };
  return {
    bool: {
      should: mounts.flatMap((m) => [{ term: { path: m.mount } }, { prefix: { path: `${m.mount}/` } }]),
      minimum_should_match: 1
    }
  };
}

/**
 * The entry a sist2 `path` sits in: the one with the longest mount that is the
 * path or a folder above it. sist2's `path` is the folder without the filename,
 * so a file at a mount's top level has the mount itself as its path.
 */
export function mountOfPath(path: string, mounts: NasMount[]): NasMount | undefined {
  const normal = normaliseMount(path);
  let best: NasMount | undefined;
  for (const m of mounts) {
    if (normal !== m.mount && !normal.startsWith(`${m.mount}/`)) continue;
    if (!best || m.mount.length > best.mount.length) best = m;
  }
  return best;
}
