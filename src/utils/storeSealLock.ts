/**
 * Which store folders are being sealed in place right now (#3089, #3100).
 *
 * One seal of a folder runs at a time in this process, and while it runs a
 * write through the store I/O is refused: a write landing between the copy and
 * the swap would be lost. Reads continue. Lives apart from the seal itself so
 * the store I/O can ask without importing the door.
 */

import { privateStoreRoot, type PrivateStoreLayout } from './privateStorePath.js';

/** What a write is told while its folder is being sealed. */
export class StoreBeingSealedError extends Error {
  readonly code = 'store-being-sealed';
  constructor(readonly store: string) {
    super(`'${store}' is being encrypted, try again in a minute`);
    this.name = 'StoreBeingSealedError';
  }
}

const inFlight = new Set<string>();

/** Take the seal of `root`; false when one is already running. */
export function beginSeal(root: string): boolean {
  if (inFlight.has(root)) return false;
  inFlight.add(root);
  return true;
}

/** Release the seal of `root`. */
export function endSeal(root: string): void {
  inFlight.delete(root);
}

/** Whether `owner`'s `store` is being sealed now. */
export function isBeingSealed(pagesDirectory: string, owner: string, store: string, layout: PrivateStoreLayout): boolean {
  return inFlight.has(privateStoreRoot(pagesDirectory, owner, store, layout));
}
