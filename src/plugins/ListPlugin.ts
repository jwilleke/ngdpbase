import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { hasPageQuery, queryPages, sortPages } from '../utils/pageQuery.js';
import { bodyLines, rowText, renderInline, errorLine, emptyLine, parseLimit, LIMIT_ERROR, limitNote } from '../utils/inlineRows.js';
import { pageUrl } from '../utils/pageUrl.js';

/**
 * `[{List}]` (#3001): shows rows.
 *
 * - Inline rows: one Markdown line each between `[{List}]` and `[{/List}]`.
 * - A page query: `tag`, `category` and `where` find pages among those the
 *   viewer may open (src/utils/pageQuery.ts, which starts from
 *   PageManager.listPagesFor as IndexPlugin does); `sort` is `title`,
 *   `modified` or `created` with `-asc` or `-desc`; `limit` caps the rows
 *   (default 50); `empty` replaces "Nothing to show."
 *
 * Rows are plain list items inside a card, so no CSS is added.
 */

const DEFAULT_LIMIT = 50;

const ListPlugin: SimplePlugin = {
  name: 'ListPlugin',
  description: 'Shows rows: Markdown lines between [{List}] and [{/List}], or pages found by tag, category or where',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const { formatAsList } = context.formatters;
    const lines = bodyLines(context.bodyContent);
    const querying = hasPageQuery(params);

    if (lines.length > 0 && querying) {
      return errorLine('List takes either rows between the List call and its closing /List call, or a page query (tag, category or where), not both. Remove one of them.');
    }

    if (lines.length > 0) {
      const items = await Promise.all(lines.map(async (line) => `<li>${await renderInline(context, rowText(line))}</li>`));
      return `<ul class="list-unstyled mb-0">\n${items.join('\n')}\n</ul>`;
    }

    if (!querying) {
      if (context.bodyContent !== null && context.bodyContent !== undefined) return emptyLine(context, params['empty']);
      return errorLine('List needs rows between the List call and its closing /List call, or a page query (tag, category or where). Add one of them.');
    }

    const limit = parseLimit(params['limit'], DEFAULT_LIMIT);
    if (limit === null) return errorLine(LIMIT_ERROR);

    const result = await queryPages(context, params, { withMetadata: true });
    if (!result.ok) return errorLine(result.error);
    if (result.pages.length === 0) return emptyLine(context, params['empty']);

    const sorted = sortPages(context.formatters, result.pages, params['sort'] === undefined ? undefined : String(params['sort']));
    const shown = sorted.slice(0, limit);
    const links = shown.map((page) => ({ href: pageUrl(page.name), text: page.title, cssClass: 'wikipage' }));
    return formatAsList(links, { listClass: 'list-unstyled mb-0' }) + limitNote(shown.length, sorted.length);
  }
};

export default ListPlugin;
