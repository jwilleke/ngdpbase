import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { hasPageQuery, queryPages, sortPages, type MatchedPage } from '../utils/pageQuery.js';
import {
  bodyLines, isTableRule, splitCells, renderInline, errorLine, emptyLine, parseLimit, LIMIT_ERROR, limitNote
} from '../utils/inlineRows.js';
import { pageUrl } from '../utils/pageUrl.js';

/**
 * `[{DataTable}]` (#3001): shows a table.
 *
 * Named DataTable because `[{Table}]` is the JSPWiki marker that turns on `#`
 * row numbering (TablePlugin); reusing the name would change what existing
 * pages mean.
 *
 * - Inline rows: `a | b | c` lines between `[{DataTable}]` and
 *   `[{/DataTable}]`. The first line is the header. A pasted Markdown table
 *   works: edge pipes and the `---` line are dropped.
 * - A page query: `tag`, `category` and `where` find pages among those the
 *   viewer may open (src/utils/pageQuery.ts). `columns` names the columns,
 *   `title,modified` when absent; each is `title`, `modified`, `created`,
 *   `author`, `category`, `tags`, or the name of a frontmatter field, with an
 *   optional header as `key:Header`. `sort`, `limit` and `empty` are as in List.
 *
 * The table is the shared sortable table of pluginFormatters.formatAsTable, so
 * its look and its click-to-sort come from code that already ships.
 */

const DEFAULT_LIMIT = 50;
const DEFAULT_COLUMNS = 'title,modified';

/** Fields that hold who may read a page or a secret: a column never shows them. */
const WITHHELD = /acl|audience|password|secret|token|credential|permission|access|allow|deny|encrypt|signature/i;

const BUILT_IN: Record<string, string> = {
  title: 'Title', modified: 'Modified', created: 'Created', author: 'Author', category: 'Category', tags: 'Tags'
};

interface Column { key: string; label: string }

function parseColumns(spec: string): Column[] | { error: string } {
  const columns: Column[] = [];
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf(':');
    const key = (at > 0 ? part.slice(0, at) : part).trim();
    const custom = at > 0 ? part.slice(at + 1).trim() : '';
    const builtIn = BUILT_IN[key.toLowerCase()];
    if (!builtIn && WITHHELD.test(key)) {
      return { error: `The column "${key.replace(/[<>&"']/g, '')}" cannot be shown: it holds access rules or secrets. Name a different frontmatter field in columns.` };
    }
    columns.push({ key: builtIn ? key.toLowerCase() : key, label: custom || builtIn || key });
  }
  return columns;
}

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

const asText = (value: unknown): string => {
  if (Array.isArray(value)) return value.filter(isScalar).map(String).join(', ');
  return isScalar(value) ? String(value) : '';
};

function timeText(context: PluginContext, value: unknown): string {
  const date = new Date(asText(value));
  return Number.isNaN(date.getTime()) ? '' : context.formatters.formatDateTime(date);
}

/** One cell as HTML (escaped). */
function cellFor(context: PluginContext, page: MatchedPage, column: Column): string {
  const { escapeHtml } = context.formatters;
  const meta = page.metadata ?? {};
  switch (column.key) {
  case 'title': return `<a href="${pageUrl(page.name)}" class="wikipage">${escapeHtml(page.title)}</a>`;
  case 'modified': return escapeHtml(timeText(context, meta['lastModified']));
  case 'created': return escapeHtml(timeText(context, meta['created']));
  case 'author': return escapeHtml(asText(meta['author']));
  case 'category': return escapeHtml(asText(meta['category'] ?? meta['system-category']));
  case 'tags': return escapeHtml([meta['user-keywords'], meta['system-keywords']].map(asText).filter(Boolean).join(', '));
  default: return escapeHtml(asText(meta[column.key]));
  }
}

const DataTablePlugin: SimplePlugin = {
  name: 'DataTablePlugin',
  description: 'Shows a table: rows of cells between [{DataTable}] and [{/DataTable}], or pages found by tag, category or where',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const { formatAsTable } = context.formatters;
    const lines = bodyLines(context.bodyContent).filter((l) => !isTableRule(l));
    const querying = hasPageQuery(params);
    const emptyMessage = typeof params['empty'] === 'string' && params['empty'].trim() ? params['empty'].trim() : 'Nothing to show.';

    if (lines.length > 0 && querying) {
      return errorLine('DataTable takes either rows between the DataTable call and its closing /DataTable call, or a page query (tag, category or where), not both. Remove one of them.');
    }

    if (lines.length > 0) {
      const [headerLine, ...rowLines] = lines as [string, ...string[]];
      const header = splitCells(headerLine);
      const body = await Promise.all(rowLines.map(async (line) => Promise.all(splitCells(line).map((cell) => renderInline(context, cell)))));
      const width = Math.max(header.length, ...body.map((r) => r.length));
      const pad = <T>(cells: T[], fill: T): T[] => [...cells, ...Array<T>(width - cells.length).fill(fill)];
      return formatAsTable(pad(header, ''), body.map((r) => pad(r, '')), { sortable: true, emptyMessage });
    }

    if (!querying) {
      if (context.bodyContent !== null && context.bodyContent !== undefined) return emptyLine(context, params['empty']);
      return errorLine('DataTable needs rows between the DataTable call and its closing /DataTable call, or a page query (tag, category or where). Add one of them.');
    }

    const limit = parseLimit(params['limit'], DEFAULT_LIMIT);
    if (limit === null) return errorLine(LIMIT_ERROR);
    const columns = parseColumns(typeof params['columns'] === 'string' && params['columns'].trim() ? params['columns'] : DEFAULT_COLUMNS);
    if ('error' in columns) return errorLine(columns.error);

    const result = await queryPages(context, params, { withMetadata: true });
    if (!result.ok) return errorLine(result.error);

    const sorted = sortPages(context.formatters, result.pages, params['sort'] === undefined ? undefined : String(params['sort']));
    const shown = sorted.slice(0, limit);
    const timeColumn = (key: 'lastModified' | 'created') => (_row: string[], index: number): string => asText(shown[index]?.metadata?.[key]);
    const cellDataSort: Record<number, (row: string[], rowIndex: number) => string> = {};
    columns.forEach((c, i) => {
      if (c.key === 'modified') cellDataSort[i] = timeColumn('lastModified');
      if (c.key === 'created') cellDataSort[i] = timeColumn('created');
    });
    const html = formatAsTable(
      columns.map((c) => c.label),
      shown.map((page) => columns.map((c) => cellFor(context, page, c))),
      { sortable: true, emptyMessage, cellDataSort }
    );
    return html + limitNote(shown.length, sorted.length);
  }
};

export default DataTablePlugin;
