/**
 * A file's version list (#1853): pure helpers, so the provider that writes a
 * file's record and the manager that reads it agree on numbering and on what
 * a file with no list means.
 *
 * Only a user's upload or edit is a version. A page's mention of the file
 * (written by the system on every page save) is not.
 */
import type { FileVersionEntry } from '../types/Version.js';

/** The list of a file just uploaded: version 1, recorded at the time. */
export function firstFileVersion(by: string, at: string): FileVersionEntry[] {
  return [{ version: 1, at, by, kind: 'upload' }];
}

/**
 * `list` with one more recorded edit. A file stored before versions were kept
 * has no list, and its version 1 is not stored (see {@link fileHistory}), so
 * its first recorded edit is version 2. Numbers come from the list handed in:
 * the caller reads it and writes it back in one step.
 */
export function appendFileVersion(
  list: readonly FileVersionEntry[] | undefined,
  entry: Omit<FileVersionEntry, 'version'>
): FileVersionEntry[] {
  const kept = list ?? [];
  const next = kept.length > 0 ? Math.max(...kept.map((v) => v.version)) + 1 : 2;
  return [...kept, { ...entry, version: next }];
}

/**
 * What a reader is shown: the recorded list, with a version 1 marked
 * `synthesized` in front of it when none was recorded. A copy: nothing here
 * is written back.
 */
export function fileHistory(
  recorded: readonly FileVersionEntry[] | undefined,
  uploaded: { by: string; at: string }
): FileVersionEntry[] {
  const kept = (recorded ?? []).map((v) => ({ ...v, ...(v.fields ? { fields: [...v.fields] } : {}) }));
  if (kept.some((v) => v.version === 1)) return kept;
  return [{ version: 1, at: uploaded.at, by: uploaded.by, kind: 'upload', synthesized: true }, ...kept];
}
