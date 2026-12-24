import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { hasPageQuery, queryPages } from '../utils/pageQuery.js';
import { errorLine } from '../utils/inlineRows.js';

/**
 * `[{Stat label='Open' where='status=open'}]` (#3001): one number with a label.
 *
 * The number is a literal `value`, or the count of the pages a `tag`,
 * `category` or `where` query finds among those the viewer may open (see
 * src/utils/pageQuery.ts). Put it in a `[{Widget}]` for a card.
 */

const WHOLE_NUMBER = /^-?\d{1,15}$/;

const StatPlugin: SimplePlugin = {
  name: 'StatPlugin',
  description: 'Shows one number with a label: a literal value, or a count of pages found by tag, category or where',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const { escapeHtml, formatAsCount } = context.formatters;
    const literal = params['value'] === undefined ? '' : String(params['value']).trim();
    const querying = hasPageQuery(params);

    if (literal === '' && !querying) {
      return errorLine("Stat needs value='...' or a page query (tag, category or where). Add one of them, for example where='status=open'.");
    }
    if (literal !== '' && querying) {
      return errorLine('Stat takes either a value or a page query (tag, category or where), not both. Remove one of them.');
    }

    let shown = literal;
    if (querying) {
      const result = await queryPages(context, params);
      if (!result.ok) return errorLine(result.error);
      shown = formatAsCount(result.pages.length);
    } else if (WHOLE_NUMBER.test(literal)) {
      shown = formatAsCount(Number(literal));
    }

    const label = params['label'] === undefined ? '' : String(params['label']).trim();
    return `<div class="ngdp-stat text-center"><div class="fs-2 fw-bold lh-1">${escapeHtml(shown)}</div>`
      + (label ? `<div class="text-muted small">${escapeHtml(label)}</div>` : '')
      + '</div>';
  }
};

export default StatPlugin;
