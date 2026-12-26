/**
 * A PageManager mock's `getCurrentPageProvider`, answering as the real manager
 * does (#2739): the provider only for `CORE_PAGE_PROVIDER_KEY`, `null` for any
 * other caller.
 */
import { CORE_PAGE_PROVIDER_KEY } from '../../../context/corePageProviderKey';

/** Hands out `provider` for the core key. */
export const keyedProvider = (provider: unknown) => (key?: unknown): unknown =>
  (key === CORE_PAGE_PROVIDER_KEY ? provider : null);

/** Hands out the mock's own `provider`, read at call time, so a test that swaps it is still seen. */
export const keyedProviderOf = (pm: { provider?: unknown }) => (key?: unknown): unknown =>
  (key === CORE_PAGE_PROVIDER_KEY ? pm.provider ?? null : null);
