import { randomBytes } from 'node:crypto';
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import type ConfigurationManager from '../managers/ConfigurationManager.js';

const TAB_REGEX = /\[\{Tab\s+name='([^']+)'\s*\}\]([\s\S]*?)\[\{\/Tab\}\]/g;

function newGroupId(): string {
  return randomBytes(4).toString('hex');
}

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Each panel opens on its own, as Haddock's accordion does, so no data-bs-parent.
function renderAccordion(tabs: Array<{ name: string; slug: string; content: string }>, closed: boolean): string {
  const uid = newGroupId();
  const items = tabs.map((t, i) => {
    const open = i === 0 && !closed;
    const id = `acc-${uid}-${t.slug}`;
    return '<div class="accordion-item">' +
      `<h2 class="accordion-header"><button class="accordion-button${open ? '' : ' collapsed'}" type="button" ` +
      `data-bs-toggle="collapse" data-bs-target="#${id}" aria-expanded="${open}" aria-controls="${id}">` +
      `${escapeAttribute(t.name)}</button></h2>\n` +
      `<div id="${id}" class="accordion-collapse collapse${open ? ' show' : ''}">` +
      `<div class="accordion-body">\n${t.content}\n</div></div></div>`;
  }).join('\n');
  return `<div class="accordion ngdp-accordion" id="accordion-${uid}">\n${items}\n</div>`;
}

const TabsPlugin: SimplePlugin = {
  name: 'TabsPlugin',
  description: 'Renders Bootstrap nav-tabs from [{Tab name="..."}]content[{/Tab}] body blocks',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params?: PluginParams): Promise<string> {
    const body = (context.bodyContent as string | null) ?? '';

    const tabs: Array<{ name: string; slug: string; content: string }> = [];
    let match: RegExpExecArray | null;
    TAB_REGEX.lastIndex = 0;
    while ((match = TAB_REGEX.exec(body)) !== null) {
      tabs.push({ name: match[1], slug: slugify(match[1]), content: match[2].trim() });
    }

    if (tabs.length === 0) return '';

    if (params?.mode === 'accordion') return renderAccordion(tabs, params.closed === 'true' || params.closed === true);

    const configManager = context.engine?.getManager('ConfigurationManager') as ConfigurationManager | undefined;
    const style = (typeof params?.style === 'string' && params.style) || (configManager?.getProperty('ngdpbase.tab.style', 'tabs') as string) || 'tabs';
    const persist = configManager?.getProperty('ngdpbase.tab.persist', true) as boolean;

    const uid = newGroupId();
    const storageKey = `ngdp-tab-${context.pageName ?? 'page'}-${uid}`;

    const navClass = style === 'pills' ? 'nav-pills' : style === 'underline' ? 'nav-underline' : 'nav-tabs';

    const navItems = tabs.map((t, i) => {
      const active = i === 0 ? ' active' : '';
      const selected = i === 0 ? 'true' : 'false';
      return '<li class="nav-item" role="presentation">' +
        `<button class="nav-link${active}" id="tab-${uid}-${t.slug}" ` +
        `data-bs-toggle="tab" data-bs-target="#pane-${uid}-${t.slug}" ` +
        `type="button" role="tab" aria-controls="pane-${uid}-${t.slug}" ` +
        `aria-selected="${selected}">${t.name}</button></li>`;
    }).join('\n');

    const panes = tabs.map((t, i) => {
      const active = i === 0 ? ' show active' : '';
      return `<div class="tab-pane fade${active}" id="pane-${uid}-${t.slug}" ` +
        `role="tabpanel" aria-labelledby="tab-${uid}-${t.slug}">\n${t.content}\n</div>`;
    }).join('\n');

    // The key and uid go on the wrapper for public/js/tabs-persist.js to read, so the
    // script is one static file for every page and needs no CSP nonce (#1733).
    const persistAttrs = persist ? ` data-tab-uid="${uid}" data-tab-storage-key="${escapeAttribute(storageKey)}"` : '';
    const persistScript = persist ? '\n<script src="/js/tabs-persist.js"></script>' : '';

    return `<div class="ngdp-tabs" id="tabs-${uid}"${persistAttrs}>
<ul class="nav ${navClass} mb-3" role="tablist">
${navItems}
</ul>
<div class="tab-content">
${panes}
</div>
</div>${persistScript}`;
  }
};

export default TabsPlugin;
