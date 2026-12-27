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
 * The field is closed too (#3126): `PageManager` keeps its provider in an ES
 * private field, so `(pm as any).provider` and `pm['provider']` are `undefined`
 * at runtime, however the name is spelled.
 */
export const CORE_PAGE_PROVIDER_KEY: Readonly<{ purpose: string }> = Object.freeze({ purpose: 'core page provider (#2739)' });

export type CorePageProviderKey = typeof CORE_PAGE_PROVIDER_KEY;
