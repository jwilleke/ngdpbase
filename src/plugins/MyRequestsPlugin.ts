/**
 * MyRequestsPlugin (#3030) — the requests the viewer filed, on any page.
 * MyQueuePlugin shares this rendering for the requests waiting on the viewer.
 * RequestManager scopes every read to the viewer; each item links to the core
 * request page, where the viewer replies, withdraws or decides.
 */
import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import type { ActorContext } from '../context/ActorContext.js';
import type { PersonalRequest, PersonalRequestFilter, PersonalRequestList } from '../types/Request.js';
import type { StatFilter } from '../utils/pluginFormatters.js';

interface PersonalRequestReader {
  listPersonal(ctx: ActorContext, view: 'requests' | 'queue', filter?: PersonalRequestFilter): Promise<PersonalRequestList>;
  getUnavailableReason(): string | null;
}

const FORMATS = ['list', 'table', 'count', 'stats'];
const WRAP = '<div class="personal-requests" data-personal-requests="';

function text(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' ? String(value).trim() : '';
}

/** Render either personal request list; shared by MyRequests and MyQueue. */
export async function renderPersonalRequests(context: PluginContext, params: PluginParams, view: 'requests' | 'queue'): Promise<string> {
  context.dependsOn?.('RequestManager');
  context.dependsOn?.('Clock');
  const f = context.formatters;
  const esc = f.escapeHtml;
  const viewer = context.userContext as ActorContext | undefined;
  if (!viewer) return '';
  const reader = context.engine?.getManager('RequestManager') as PersonalRequestReader | undefined;
  if (!reader?.listPersonal) return '';

  const format = (text(params.format) || 'list').toLowerCase();
  if (!FORMATS.includes(format)) {
    return '<p class="error">Unknown format \'' + esc(format) + "'. Use list, table, count or stats.</p>";
  }
  const list = (name: string, lower = true): string[] => f.splitParam(params[name]).map((v) => (lower ? v.toLowerCase() : v));
  const max = f.parseMaxParam(typeof params.max === 'boolean' ? undefined : params.max, 25);
  const filter: PersonalRequestFilter = {
    status: list('status'),
    priority: list('priority'),
    kind: list('kind', false),
    sla: (text(params.sla) || 'any').toLowerCase(),
    sort: text(params.sort).toLowerCase() || (view === 'queue' ? 'due' : ''),
    max: format === 'count' || format === 'stats' ? 0 : max
  };

  try {
    if (reader.getUnavailableReason() !== null) return '';
    const key = view === 'queue' ? 'myqueue' : 'myrequests';
    const selected = format === 'stats' ? text(context.query?.[key]).toLowerCase() : '';
    const selectedValid = ['open', 'overdue', 'due-soon', 'escalated'].includes(selected);
    const shown: PersonalRequestFilter = selectedValid ? { ...filter, status: ['open'], sla: selected === 'open' ? 'any' : selected, max } : filter;
    const result = await reader.listPersonal(viewer, view, shown);
    if (!result.allowed) return '';

    const wrap = (html: string): string => WRAP + view + '">' + html + '</div>';
    const link = (r: PersonalRequest): string => '<a class="personal-requests-link" href="/requests/' + esc(encodeURIComponent(r.id)) + '">' + esc(r.subject) + '</a>';
    const time = (iso: string): string => '<time datetime="' + esc(iso) + '" data-local-time>' + esc(iso.slice(0, 16).replace('T', ' ')) + ' UTC</time>';
    const due = (r: PersonalRequest): string => {
      if (!r.dueAt) return '';
      const state = r.overdue ? ' <span class="badge bg-danger">overdue</span>' : r.dueSoon ? ' <span class="badge bg-warning text-dark">due soon</span>' : '';
      return time(r.dueAt) + state;
    };
    const escalated = (r: PersonalRequest): string => (r.escalated ? ' <span class="badge bg-danger">escalated</span>' : '');

    if (format === 'count') return wrap('<span class="personal-requests-count">' + esc(f.formatAsCount(result.total)) + '</span>');

    const empty = view === 'queue' ? 'Nothing is waiting for you.' : 'You have no matching requests.';
    const renderList = (items: PersonalRequest[]): string =>
      items.length === 0
        ? '<p class="text-muted">' + esc(empty) + '</p>'
        : f.formatAsList(
          items.map((r) => ({
            href: '/requests/' + esc(encodeURIComponent(r.id)),
            text: r.subject,
            cssClass: 'personal-requests-link',
            trailingHtml: '<span class="personal-requests-meta small text-muted ms-2">' + esc(r.status) + ' · ' + esc(r.priority) + escalated(r) + (r.dueAt ? ' · Due ' + due(r) : '') + '</span>'
          })),
          { listClass: 'list-unstyled mb-0', itemClass: 'personal-requests-item border-bottom' }
        );

    const more = (r: PersonalRequestList): string => (max > 0 && r.total > r.items.length ? '<p class="small text-muted mt-2 mb-0">Showing ' + esc(f.formatAsCount(r.items.length)) + ' of ' + esc(f.formatAsCount(r.total)) + '.</p>' : '');

    if (format === 'table') {
      const rows = result.items.map((r) => [link(r), esc(r.kind), esc(r.status) + escalated(r), esc(r.priority), time(r.filedAt), due(r)]);
      return wrap('<div class="table-responsive">' + f.formatAsTable(['Request', 'Kind', 'Status', 'Priority', 'Filed', 'Due'], rows, { emptyMessage: empty }) + '</div>' + more(result));
    }

    if (format === 'stats') {
      const base = '/view/' + encodeURIComponent(context.pageName || '');
      const card = (label: string, value: number, name: string, tone: StatFilter['tone']): StatFilter => ({
        label,
        value: f.formatAsCount(value),
        tone,
        active: selected === name,
        href: base + '?' + key + '=' + name
      });
      const cards = f.formatStatFilters([card('Overdue', result.summary.overdue, 'overdue', 'danger'), card('Due soon', result.summary.dueSoon, 'due-soon', 'warning'), card('Escalated', result.summary.escalated, 'escalated', 'info'), card('Open', result.summary.open, 'open', 'primary')], { ariaLabel: view === 'queue' ? 'Filter your queue' : 'Filter your requests', columnClass: 'col-6 col-md-3' });
      return wrap(cards + (selectedValid ? renderList(result.items) + more(result) : ''));
    }

    return wrap(renderList(result.items) + more(result));
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'ReviewInputError') return '<p class="error">' + esc(err.message) + '</p>';
    context.engine?.logger?.error?.('[' + (view === 'queue' ? 'MyQueue' : 'MyRequests') + '] could not list requests: ' + (err instanceof Error ? err.name : 'error'));
    return '<p class="error">The requests could not be read.</p>';
  }
}

const MyRequestsPlugin: SimplePlugin = {
  name: 'MyRequestsPlugin',
  description: 'The requests the viewer filed, with links to view, reply to or withdraw each one',
  author: 'ngdpbase',
  version: '1.0.0',
  execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    return renderPersonalRequests(context, params, 'requests');
  }
};

export default MyRequestsPlugin;
