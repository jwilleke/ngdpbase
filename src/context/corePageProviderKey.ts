/**
 * The key core passes to `PageManager.getCurrentPageProvider` (#2739).
 *
 * An add-on holds the real `PageManager` through `engine.getManager`, and
 * the provider it used to hand out writes and deletes pages without the
 * page write door. `getCurrentPageProvider` now returns the provider only
 * for this exact object and `null` for anything else, so the control is who
 * holds the key, not how the call is spelled: a computed method name or an
 * add-on installed under `<data>/addons` gets `null` the same as one under
 * `addons/`.
 *
 * Not part of the add-on API: `host` does not expose it, and an add-on may
 * not value-import core source (rules 1 and 5 of
 * `scripts/check-addon-boundary.ts`). Compared by identity, so a copy or an
 * object of the same shape is refused.
 *
 * What this does not close: `PageManager.provider` is private to TypeScript
 * only, so `(pm as any).provider` still reaches it at runtime.
 */
export const CORE_PAGE_PROVIDER_KEY: Readonly<{ purpose: string }> = Object.freeze({ purpose: 'core page provider (#2739)' });

export type CorePageProviderKey = typeof CORE_PAGE_PROVIDER_KEY;
