import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import type { ActorContext } from '../context/ActorContext.js';
import type { DataColumn, DataSourceParams, DataSourceRegistry, DataSourceResult, RegisteredDataSource } from '../utils/dataSources.js';
import { errorLine, emptyLine, parseLimit, limitNote } from '../utils/inlineRows.js';
import logger from '../utils/logger.js';

/**
 * `[{Data source='accounting-dues.my-dues' format='table' columns='month,amount' sort='month' max=12}]` (#2074):
 * shows the rows a data source an add-on registered returns.
 *
 * An add-on supplies columns and rows (`host.registerDataSource`) and writes no
 * HTML; this plugin renders them through core's formatters and escapes every
 * value, so every add-on's data looks the same and a page can show any of it.
 *
 * - `format`: `table` (default), `list` (first column is the label, the rest
 *   its value) or `count` (the number of rows).
 * - `columns`: `key` or `key:Header`, comma separated; the source's own
 *   columns when absent.
 * - `sort`: a column key, with `-asc` or `-desc`. `max`: most rows shown.
 * - `empty`: text for no rows.
 * - Any other parameter goes to the source unchanged (`year='2026'`).
 *
 * The source decides what the viewer may see. A source that is unknown, throws,
 * hangs or returns something that is not columns and rows shows "Not available",
 * and is logged with its name; it is never an error page.
 *
 * Caching: the topics the source names in `dependsOn` are the page's
 * dependencies; a source that names none, or that is not available, keeps the
 * page out of the cache.
 */

/** How long a source may take before it is "Not available". */
export const DATA_SOURCE_TIMEOUT_MS = 10_000;
const DEFAULT_MAX = 50;
const FORMATS = ['table', 'list', 'count'] as const;
type Format = (typeof FORMATS)[number];
/** Parameters this plugin reads itself; the rest go to the source. */
const OWN_PARAMS = new Set(['source', 'format', 'columns', 'sort', 'max', 'empty']);
const CURRENCY = /^[A-Za-z]{3}$/;

const NOT_AVAILABLE = '<p class="text-muted fst-italic">Not available.</p>';

const isScalar = (value: unknown): value is string | number | boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';

function asText(value: unknown): string {
  if (Array.isArray(value)) return value.filter(isScalar).map(String).join(', ');
  return isScalar(value) ? String(value) : '';
}

/** One cell as plain text, by the column's type. The caller escapes it. */
function cellText(context: PluginContext, column: DataColumn, row: Record<string, unknown>): string {
  const value = row[column.key];
  switch (column.type) {
  case 'number':
    return typeof value === 'number' && Number.isFinite(value) ? context.formatters.formatAsCount(value) : asText(value);
  case 'date': {
    const date = value instanceof Date ? value : new Date(typeof value === 'string' || typeof value === 'number' ? value : NaN);
    return Number.isNaN(date.getTime()) ? '' : context.formatters.formatDateTime(date);
  }
  case 'money': {
    // Whole minor units, and a currency the data names: the row's own field, else the column's.
    const rowCurrency = column.currencyKey ? row[column.currencyKey] : undefined;
    const currency = rowCurrency !== undefined && rowCurrency !== null ? rowCurrency : column.currency;
    if (typeof currency !== 'string' || !CURRENCY.test(currency)) return '';
    if (typeof value !== 'number' || !Number.isInteger(value)) return '';
    return context.formatters.formatMoney(value, currency.toUpperCase());
  }
  default:
    return asText(value);
  }
}

function compare(a: unknown, b: unknown): number {
  const aMissing = a === undefined || a === null || a === '';
  const bMissing = b === undefined || b === null || b === '';
  if (aMissing || bMissing) return aMissing === bMissing ? 0 : aMissing ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return asText(a).localeCompare(asText(b), undefined, { numeric: true });
}

/** Columns the author asked for, by key, with optional headers; or an error message (already escaped). */
function chooseColumns(context: PluginContext, offered: DataColumn[], spec: unknown): DataColumn[] | { error: string } {
  if (typeof spec !== 'string' || !spec.trim()) return offered;
  const chosen: DataColumn[] = [];
  for (const part of spec.split(',').map((p) => p.trim()).filter(Boolean)) {
    const at = part.indexOf(':');
    const key = (at > 0 ? part.slice(0, at) : part).trim();
    const header = at > 0 ? part.slice(at + 1).trim() : '';
    const found = offered.find((c) => c.key === key);
    if (!found) {
      const { escapeHtml } = context.formatters;
      return { error: `The source has no column "${escapeHtml(key)}". Its columns are: ${escapeHtml(offered.map((c) => c.key).join(', '))}.` };
    }
    chosen.push(header ? { ...found, label: header } : found);
  }
  return chosen;
}

function validResult(result: unknown): result is DataSourceResult {
  if (!result || typeof result !== 'object') return false;
  const { columns, rows } = result as { columns?: unknown; rows?: unknown };
  return Array.isArray(columns) && Array.isArray(rows)
    && columns.every((c) => !!c && typeof c === 'object' && typeof (c as DataColumn).key === 'string' && typeof (c as DataColumn).label === 'string')
    && rows.every((r) => !!r && typeof r === 'object' && !Array.isArray(r));
}

/** The source's answer within the time limit; rejects on a throw (sync or async), a timeout or a malformed result. */
async function readSource(source: RegisteredDataSource, viewer: ActorContext, params: DataSourceParams): Promise<DataSourceResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${DATA_SOURCE_TIMEOUT_MS / 1000} seconds`)), DATA_SOURCE_TIMEOUT_MS);
  });
  try {
    const result: unknown = await Promise.race([Promise.resolve().then(() => source.read(viewer, params)), timeout]);
    if (!validResult(result)) throw new Error('it did not return columns and rows');
    return result;
  } finally {
    clearTimeout(timer);
  }
}

const DataPlugin: SimplePlugin = {
  name: 'DataPlugin',
  description: "Shows the rows a data source an add-on registered returns: [{Data source='slug.name' format='table'}]",
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const { escapeHtml, formatAsTable, formatAsCount } = context.formatters;
    const id = typeof params['source'] === 'string' ? params['source'].trim() : '';
    if (!id) {
      return errorLine("Data needs source='slug.name', the data source an add-on registered. Add it, for example [{Data source='accounting-dues.my-dues'}].");
    }

    const format = (typeof params['format'] === 'string' && params['format'].trim() ? params['format'].trim().toLowerCase() : 'table') as Format;
    if (!FORMATS.includes(format)) {
      return errorLine(`Unknown format "${escapeHtml(String(params['format']))}". Use one of: ${FORMATS.join(', ')}.`);
    }
    const max = parseLimit(params['max'], DEFAULT_MAX);
    if (max === null) return errorLine('Invalid "max" parameter: must be a positive whole number, for example max=\'12\'.');

    // From here a source that cannot be shown is "Not available", and the page is not cached.
    const notAvailable = (): string => {
      context.markVolatile?.();
      return NOT_AVAILABLE;
    };

    const registry = (context.engine?.getManager('AddonsManager') as { dataSources?: DataSourceRegistry } | null | undefined)?.dataSources;
    const source = registry?.get(id);
    const viewer = context['userContext'] as ActorContext | undefined;
    if (!source || !viewer) return notAvailable();

    // Cache: the page depends on what the source says it reads; with no topics it cannot be cached.
    const topics = Array.isArray(source.dependsOn) ? source.dependsOn.filter((t): t is string => typeof t === 'string' && t !== '') : [];
    if (topics.length === 0) context.markVolatile?.();
    else topics.forEach((topic) => context.dependsOn?.(topic));

    const forSource: DataSourceParams = {};
    for (const [key, value] of Object.entries(params)) {
      if (!OWN_PARAMS.has(key) && value !== undefined) forSource[key] = value;
    }

    let result: DataSourceResult;
    try {
      result = await readSource(source, viewer, forSource);
    } catch (err) {
      logger.error(`[DataPlugin] data source '${id}' failed on page '${context.pageName}': ${err instanceof Error ? err.message : String(err)}`);
      return notAvailable();
    }

    if (format === 'count') return escapeHtml(formatAsCount(result.rows.length));
    if (result.rows.length === 0) return emptyLine(context, params['empty']);

    const columns = chooseColumns(context, result.columns, params['columns']);
    if ('error' in columns) return errorLine(columns.error);

    let rows = result.rows;
    if (typeof params['sort'] === 'string' && params['sort'].trim()) {
      const direction = /-(asc|desc)$/.exec(params['sort'].trim());
      const key = direction ? params['sort'].trim().slice(0, -direction[0].length) : params['sort'].trim();
      if (!result.columns.some((c) => c.key === key)) {
        return errorLine(`The source has no column "${escapeHtml(key)}" to sort by. Its columns are: ${escapeHtml(result.columns.map((c) => c.key).join(', '))}.`);
      }
      const sign = direction?.[1] === 'desc' ? -1 : 1;
      rows = [...rows].sort((a, b) => sign * compare(a[key], b[key]));
    }
    const shown = rows.slice(0, max);
    const note = limitNote(shown.length, rows.length);

    if (format === 'list') {
      // A label and a value per row, not page links: the first column names the row, the rest are its value.
      const [labelColumn, ...valueColumns] = columns;
      if (!labelColumn) return emptyLine(context, params['empty']);
      const items = shown.map((row) => {
        const value = valueColumns.map((c) => cellText(context, c, row)).filter(Boolean).join(' · ');
        return `<li><span class="fw-semibold">${escapeHtml(cellText(context, labelColumn, row))}</span>`
          + (value ? ` <span class="text-muted">${escapeHtml(value)}</span>` : '') + '</li>';
      });
      return `<ul class="plugin-list">\n${items.join('\n')}\n</ul>` + note;
    }

    const html = formatAsTable(
      columns.map((c) => c.label),
      shown.map((row) => columns.map((c) => escapeHtml(cellText(context, c, row)))),
      { sortable: true }
    );
    return html + note;
  }
};

export default DataPlugin;
