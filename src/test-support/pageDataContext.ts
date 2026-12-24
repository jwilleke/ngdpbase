/**
 * A plugin context for the Stat, List and DataTable tests (#3001): a
 * PageManager that lists only what the viewer may open, and the frontmatter of
 * every page it has. `calls` records what the plugin asked for.
 */
import type { PluginContext } from '../plugins/types.js';
import { TEST_FORMATTERS } from './plugins.js';

export type Meta = Record<string, unknown>;

export const VIEWER = { username: 'viewer', roles: ['reader', 'All'] };

/** Every page in the wiki. `Secret` is one the viewer may not open. */
export const WIKI: Record<string, Meta> = {
  Alpha: {
    title: 'Alpha', category: 'Notes', 'user-keywords': ['ops', 'Weekly'], author: 'jim',
    lastModified: '2026-03-01T10:00:00.000Z', created: '2026-01-01T10:00:00.000Z', status: 'open', priority: 2
  },
  Beta: {
    title: 'Beta', 'system-category': 'general', 'system-keywords': ['capture'], author: 'gus',
    lastModified: '2026-05-01T10:00:00.000Z', created: '2026-02-01T10:00:00.000Z', status: 'closed', owner: ['jim', 'gus']
  },
  Gamma: {
    title: 'Gamma', category: 'Notes', 'user-keywords': ['ops'], author: 'jim',
    lastModified: '2026-04-01T10:00:00.000Z', created: '2026-03-01T10:00:00.000Z', status: 'open', acl: 'secret-acl-text'
  },
  Secret: {
    title: 'Secret', category: 'Notes', 'user-keywords': ['ops'], author: 'jim',
    lastModified: '2026-06-01T10:00:00.000Z', created: '2026-04-01T10:00:00.000Z', status: 'open'
  }
};

export interface Calls {
  listed: Array<{ subject: unknown; action: string }>;
  metadataFor: string[];
}

export interface BuildOptions {
  wiki?: Record<string, Meta>;
  hidden?: string[];
  body?: string | null;
  renderBody?: ((markup: string) => Promise<string>) | null;
  userContext?: unknown;
  noPageManager?: boolean;
  failMetadataFor?: string[];
}

export function build(options: BuildOptions = {}): { context: PluginContext; calls: Calls } {
  const wiki = options.wiki ?? WIKI;
  const hidden = options.hidden ?? ['Secret'];
  const calls: Calls = { listed: [], metadataFor: [] };
  const pageManager = {
    listPagesFor: async (subject: unknown, action: string) => {
      calls.listed.push({ subject, action });
      return Object.keys(wiki).filter((n) => !hidden.includes(n)).sort();
    },
    getPageMetadata: async (name: string) => {
      calls.metadataFor.push(name);
      if (options.failMetadataFor?.includes(name)) throw new Error(`cannot read ${name}`);
      return wiki[name] ?? null;
    }
  };
  const context = {
    pageName: 'Dashboard',
    linkGraph: {},
    formatters: TEST_FORMATTERS,
    userContext: 'userContext' in options ? options.userContext : VIEWER,
    engine: { getManager: (name: string) => (name === 'PageManager' && !options.noPageManager ? pageManager : undefined) },
    bodyContent: options.body ?? null,
    ...(options.renderBody === null ? {} : { renderBody: options.renderBody ?? (async (m: string) => `<p>${m}</p>`) })
  } as unknown as PluginContext;
  return { context, calls };
}
