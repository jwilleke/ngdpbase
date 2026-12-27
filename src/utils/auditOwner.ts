/**
 * The owner an audit row names (#1825 slice 2).
 *
 * A person's access view ({@link AuditManager.searchEntriesAbout}) lists every
 * row whose `user`, `metadata.owner` (the identity @id, #2041) or
 * `metadata.ownerUser` (the username) is them. A row written when someone else
 * acts on a person's page or file (an administrator, a share-link reader, a
 * refused person) has the actor as `user`, so without an owner it never reaches
 * the person it is about. These helpers give every such event the same two
 * fields, so the row matches {@link recordIsAbout} whoever acted.
 *
 * Only a person's own container names an owner: a public page, a shared-folder
 * page and the shared pool belong to nobody in particular, so their rows stay
 * as they were.
 */
import { systemContext } from '../context/bootActions.js';
import { parsePrivatePageName, isSharedFolderOwner } from './privateStorePath.js';
import { isReservedUsername, normalizeUsername } from './username.js';
import logger from './logger.js';

type EngineLike = { getManager: (name: string) => unknown } | null | undefined;

/** The metadata fields a row carries to be about its owner; empty for no owner. */
export interface AuditOwner {
  owner?: string;
  ownerUser?: string;
}

/** The username that owns a vault page, or null for a public page, a shared-folder page or a non-name. */
export function vaultPageOwnerUsername(pageName: unknown): string | null {
  const parsed = parsePrivatePageName(pageName);
  if (!parsed || isSharedFolderOwner(parsed.owner)) return null;
  return parsed.owner;
}

/**
 * The owner fields for `username`: the identity @id and the username. Where the
 * identity store has no answer (no account, down, not wired) the username
 * stands in for the @id, so the row still matches by name. No username, a
 * principal or an @id names nobody.
 */
export async function auditOwnerOf(engine: EngineLike, username: string | null | undefined): Promise<AuditOwner> {
  if (typeof username !== 'string' || !username.trim() || isReservedUsername(username)) return {};
  const ownerUser = normalizeUsername(username);
  let id: string | null = null;
  try {
    const identities = engine?.getManager('IdentityManager') as { identityIdOf?: (ctx: unknown, name: string) => Promise<string | null> } | null | undefined;
    id = (await identities?.identityIdOf?.(systemContext(engine, 'name the owner of an audit record: their identity @id (#1825)'), ownerUser)) ?? null;
  } catch (err) {
    logger.warn(`[audit] could not look up an owner's identity @id: ${err instanceof Error ? err.message : String(err)}`);
  }
  return { owner: id ?? ownerUser, ownerUser };
}

/** The owner fields of the vault a page is in; empty for a page that is nobody's. */
export async function auditOwnerOfPage(engine: EngineLike, pageName: unknown): Promise<AuditOwner> {
  return auditOwnerOf(engine, vaultPageOwnerUsername(pageName));
}
