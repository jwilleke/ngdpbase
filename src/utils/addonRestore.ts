/**
 * Where an add-on's files go when a site restore brings them back on a host
 * that has not loaded the add-on (#3401). Locations are kept relative to the
 * site's storage, never as absolute paths of the host the backup came from.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';

export interface AddonLocation {
  storage: 'FAST_STORAGE' | 'SLOW_STORAGE';
  /** Relative, posix; inside the storage folder. */
  relative: string;
  kind: 'folder' | 'file';
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isAddonRestoreSlug(slug: string): boolean {
  return SLUG.test(slug) && !['__proto__', 'constructor', 'prototype'].includes(slug);
}

export function within(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

export function overlaps(a: string, b: string): boolean {
  return within(a, b) || within(b, a);
}

/** The location of an add-on path under this site's storage, or null when it is outside both. */
export function locateAddonPath(file: string, kind: 'folder' | 'file', fast: string, slow: string | undefined): AddonLocation | null {
  const abs = path.resolve(file);
  for (const [storage, root] of [['FAST_STORAGE', fast], ['SLOW_STORAGE', slow]] as const) {
    if (!root) continue;
    const base = path.resolve(root);
    if (abs !== base && within(base, abs)) {
      return { storage, relative: path.relative(base, abs).split(path.sep).join('/'), kind };
    }
  }
  return null;
}

/** This site's path for a recorded location. Throws when the backup names anything unsafe. */
export function resolveAddonLocation(location: unknown, fast: string, slow: string | undefined): { file: string; kind: 'folder' | 'file' } {
  const loc = location as Partial<AddonLocation> | null;
  if (!loc || typeof loc !== 'object' || (loc.storage !== 'FAST_STORAGE' && loc.storage !== 'SLOW_STORAGE')
    || typeof loc.relative !== 'string' || (loc.kind !== 'folder' && loc.kind !== 'file')) {
    throw new Error("The backup names an add-on location that can't be read; nothing was staged");
  }
  const parts = loc.relative.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) {
    throw new Error("The backup names an add-on location outside its storage: '" + loc.relative + "'; nothing was staged");
  }
  const root = path.resolve(loc.storage === 'FAST_STORAGE' ? fast : (slow || fast));
  const file = path.resolve(root, ...parts);
  if (file === root || !within(root, file)) throw new Error("The backup names an add-on location outside its storage: '" + loc.relative + "'; nothing was staged");
  return { file, kind: loc.kind };
}

/** Refuse a target that is, or is reached through, a symbolic link below its storage folder. */
export function assertNoAddonSymlinks(file: string, roots: string[]): void {
  const abs = path.resolve(file);
  for (const r of roots) {
    const root = path.resolve(r);
    if (!within(root, abs) || root === abs) continue;
    let current = root;
    for (const part of path.relative(root, abs).split(path.sep)) {
      current = path.join(current, part);
      const st = lstatSync(current, { throwIfNoEntry: false });
      if (!st) break;
      if (st.isSymbolicLink()) throw new Error('The add-on restore target ' + abs + ' goes through a symbolic link; nothing was staged');
    }
  }
}
