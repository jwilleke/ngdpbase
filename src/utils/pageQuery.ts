// Stub so the failing tests fail on assertions, not on a missing import (#3001).
import type { PluginContext, PluginParams } from '../plugins/types.js';

export interface MatchedPage { name: string; title: string; metadata: Record<string, unknown> | null }
export type PageQueryResult = { ok: true; pages: MatchedPage[] } | { ok: false; error: string };

export function hasPageQuery(_params: PluginParams): boolean {
  return false;
}

export async function queryPages(_context: PluginContext, _params: PluginParams, _options: { withMetadata?: boolean } = {}): Promise<PageQueryResult> {
  return { ok: true, pages: [] };
}

export function sortPages(pages: MatchedPage[], _sort: string | undefined): MatchedPage[] {
  return pages;
}
