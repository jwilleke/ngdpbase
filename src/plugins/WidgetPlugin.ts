import path from 'node:path';
import ejs from 'ejs';
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import { escapeHtml } from '../utils/pluginFormatters.js';
import logger from '../utils/logger.js';

/**
 * `[{Widget title='T'}]body[{/Widget}]` (#3001): frames a body as one card.
 *
 * The header is views/_card-summary.ejs, the one the admin cards use, inside
 * the same card shell, so the frame takes its look from the existing card
 * classes and theme variables and adds no CSS. The body is rendered through
 * `renderBody`, so Markdown, links and plugin calls inside it work.
 *
 * Error boundary: PluginManager.execute turns a throwing plugin into the text
 * `Plugin 'X' error: message`. Inside a Widget that text is replaced by "could
 * not be read", so one broken call never breaks the card or the page, and the
 * raw message never reaches the reader.
 */

const DEFAULT_ICON = 'fa-th-large';
const ICON_PATTERN = /^fa-[a-z0-9-]+$/i;
const COULD_NOT_BE_READ = '<span class="text-muted fst-italic">could not be read</span>';

// The parser wraps a plugin's output in <span class="wiki-plugin" ...>; the whole span goes.
const WRAPPED_ERROR = /<span\b[^>]*\bclass="[^"]*\bwiki-plugin\b[^"]*"[^>]*>\s*Plugin '[^'<>\n]*' error:[^]*?<\/span>/g;
// An error not in a span (bare, or in a <p> beside other output) goes to the end of its line or its tag.
const BARE_ERROR = /Plugin '[^'<>\n]*' error:[^<\n]*/g;

function containErrors(html: string): string {
  return html.replace(WRAPPED_ERROR, COULD_NOT_BE_READ).replace(BARE_ERROR, COULD_NOT_BE_READ);
}

function text(value: PluginParams[string]): string {
  return value === undefined || value === null ? '' : String(value);
}

function isOff(value: PluginParams[string]): boolean {
  return value === false || ['false', '0', 'no'].includes(text(value).trim().toLowerCase());
}

function isOn(value: PluginParams[string]): boolean {
  return value === true || ['true', '1', 'yes'].includes(text(value).trim().toLowerCase());
}

const WidgetPlugin: SimplePlugin = {
  name: 'WidgetPlugin',
  description: 'Frames a body as one card: [{Widget title="..."}]body[{/Widget}]',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const body = context.bodyContent ?? '';
    const collapsible = !isOff(params.collapsible);
    const collapsed = collapsible && isOn(params.collapsed);
    const icon = typeof params.icon === 'string' && ICON_PATTERN.test(params.icon) ? params.icon : DEFAULT_ICON;

    let inner: string;
    try {
      inner = typeof context.renderBody === 'function'
        ? containErrors(await context.renderBody(body))
        : escapeHtml(body);
    } catch (err) {
      logger.warn(`WidgetPlugin: the body of a Widget on '${context.pageName}' failed to render: ${(err as Error).message}`);
      inner = COULD_NOT_BE_READ;
    }

    const header = await ejs.renderFile(path.join(process.cwd(), 'views', '_card-summary.ejs'), {
      icon,
      title: text(params.title),
      hint: text(params.hint),
      badge: text(params.badge),
      chevron: collapsible,
      plain: !collapsible
    });

    const content = `${header}<div class="mt-3">\n${inner}\n</div>`;
    const card = collapsible ? `<details${collapsed ? '' : ' open'}>${content}</details>` : content;
    return `<div class="card mb-4 ngdp-widget"><div class="card-body py-2">${card}</div></div>`;
  }
};

export default WidgetPlugin;
