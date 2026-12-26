/**
 * NotificationsPlugin (#3059) — the one list of notices behind both
 * /my/notifications and /admin/notifications, and usable on a wiki page.
 *
 * Usage:
 *   [{Notifications}]                        — the viewer's own open notices
 *   [{Notifications scope=all status=all}]   — every notice (administrators only)
 *
 * Parameters:
 *   scope        `mine` (default) or `all`. `all` is answered as `mine` for anyone without
 *                admin access, whether it came from the parameter or the query string.
 *   status       `active` (default), `expired`, `resolved` or `all`; `?status=` overrides it.
 *   page         1-based; `?page=` overrides it.
 *   pageSize     notices per page, default 25, capped by the manager.
 *   showStats    the coloured boxes, which are the status filters (server-side links).
 *   showClearAll the Clear All Active button (administrators; only under status=active).
 *   autoRefresh  reload the page every 30 seconds, except while a box is ticked.
 *
 * The routes pass `basePath` (where the forms post and the links go), `csrfToken`
 * and, when asked for, `autoRefresh`; with no `csrfToken` the list is read-only.
 * Nothing is changed here: the Dismiss, Dismiss selected and Clear All Active
 * forms post to routes, which check the permission. Every field is escaped.
 */

import type { SimplePlugin, PluginContext, PluginParams } from './types.js';
import type { ActorContext } from '../context/ActorContext.js';
import type { NotificationFilter, NotificationPage, NotificationRow } from '../managers/NotificationManager.js';
import type { StatFilter } from '../utils/pluginFormatters.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';

interface NotificationReader {
  queryNotifications(ctx: ActorContext, query: { scope: 'mine' | 'all'; status: NotificationFilter; page: number; pageSize: number }): Promise<NotificationPage>;
}

const STATUSES: readonly NotificationFilter[] = ['all', 'active', 'expired', 'resolved'];
const LEVEL_CLASS: Record<string, string> = { error: 'danger', warning: 'warning', success: 'success', info: 'info' };
const READ_ONLY_TITLE = 'Requires the \'admin-system\' permission — this account has read-only access';

function flag(value: unknown, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  return value === true || (typeof value === 'string' && value.toLowerCase() === 'true');
}

const NotificationsPlugin: SimplePlugin = {
  name: 'NotificationsPlugin',
  description: 'The viewer\'s notices, or every notice for an administrator, filtered and paginated',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams = {}): Promise<string> {
    const f = context.formatters;
    const esc = f.escapeHtml;
    // Per viewer, and it changes when a notice is added: never kept in the page cache.
    context.markVolatile?.();

    const query = context.query ?? {};
    const subject = context.userContext as ActorContext | undefined;
    const reader = context.engine?.getManager?.('NotificationManager') as NotificationReader | undefined;
    if (!subject || !reader?.queryNotifications) return '<p class="text-muted">Notifications are not available.</p>';
    // A page anyone may read can embed this plugin; broadcast notices are not for a signed-out visitor.
    if ((subject as { isAuthenticated?: boolean }).isAuthenticated === false) return '<p class="text-muted">Sign in to see your notifications.</p>';

    const asked = String(params.scope ?? query['scope'] ?? 'mine').toLowerCase() === 'all' ? 'all' : 'mine';
    const statusAsked = String(query['status'] ?? params.status ?? 'active').toLowerCase();
    const status = (STATUSES as readonly string[]).includes(statusAsked) ? statusAsked as NotificationFilter : 'active';
    const pageAsked = f.parsePageParam(query['page'] ?? params.page);
    const pageSize = f.parsePageSizeParam(typeof params.pageSize === 'boolean' ? undefined : params.pageSize, 25);

    const result = await reader.queryNotifications(subject, { scope: asked, status, page: pageAsked, pageSize });

    const basePath = typeof context['basePath'] === 'string' && context['basePath'].startsWith('/')
      ? context['basePath'] : result.scope === 'all' ? '/admin/notifications' : '/my/notifications';
    const csrf = typeof context['csrfToken'] === 'string' ? context['csrfToken'] : '';
    // Only a viewer who may change everyone's notices may use the controls on the whole list.
    const canManage = result.scope === 'mine' || await subjectMayDo(context.engine, subject, 'admin-system');
    const lock = canManage ? '' : ` disabled aria-disabled="true" title="${esc(READ_ONLY_TITLE)}"`;
    const keepScope = query['scope'] ? `&scope=${encodeURIComponent(query['scope'])}` : '';
    const hrefFor = (page: number): string => `${basePath}?status=${result.status}${keepScope}&page=${page}`;

    const parts: string[] = [`<div class="notifications-plugin" data-notifications${flag(params.autoRefresh, false) ? ' data-refresh-seconds="30"' : ''}>`];

    if (flag(params.showStats, true)) {
      const box = (label: string, key: NotificationFilter, tone: 'primary' | 'success' | 'warning' | 'info'): StatFilter => ({
        label, value: result.counts[key], tone, active: result.status === key, href: `${basePath}?status=${key}${keepScope}&page=1`
      });
      parts.push(f.formatStatFilters([
        box('All', 'all', 'primary'), box('Active', 'active', 'success'),
        box('Expired', 'expired', 'warning'), box('Resolved', 'resolved', 'info')
      ], { ariaLabel: 'Filter notifications', columnClass: 'col-6 col-md-3' }));
    }

    if (csrf && flag(params.showClearAll, false) && result.scope === 'all' && result.status === 'active' && result.counts.active > 0) {
      const confirm = `Delete all ${result.counts.active} active notifications for everyone? This cannot be undone.`;
      parts.push(`<form method="POST" action="${esc(basePath)}/clear-all" class="mb-3">`
        + `<input type="hidden" name="_csrf" value="${esc(csrf)}">`
        + `<input type="hidden" name="returnTo" value="${esc(hrefFor(result.page))}">`
        + `<button type="submit" class="btn btn-outline-danger btn-sm" data-notifications-clear-all data-confirm="${esc(confirm)}"${lock}>`
        + '<i class="fas fa-trash"></i> Clear All Active</button> '
        + '<small class="text-muted">deletes for everyone</small></form>');
    }

    if (result.items.length === 0) {
      parts.push('<div class="text-center py-4"><i class="fas fa-bell-slash fa-3x text-muted mb-3"></i>'
        + '<p class="text-muted" data-notifications-empty>No notifications</p></div>');
    } else {
      const body = result.items.map((n) => card(n, { esc, basePath, csrf, canManage })).join('');
      if (csrf) {
        const any = result.items.some((n) => n.dismissable);
        parts.push(`<form method="POST" action="${esc(basePath)}/dismiss-selected" data-notifications-bulk>`
          + `<input type="hidden" name="_csrf" value="${esc(csrf)}">`
          + `<input type="hidden" name="returnTo" value="${esc(hrefFor(result.page))}">`
          + (any
            ? '<div class="d-flex align-items-center gap-3 mb-3">'
              + `<label class="form-check-label"><input type="checkbox" class="form-check-input me-1" data-notifications-select-all${lock}> Select this page</label>`
              + `<button type="submit" class="btn btn-outline-secondary btn-sm" data-notifications-dismiss-selected${lock}>`
              + '<i class="fas fa-times"></i> Dismiss selected</button>'
              + '<small class="text-muted">hides for you</small></div>'
            : '')
          + body + '</form>');
      } else {
        parts.push(body);
      }
    }

    parts.push(f.formatPaginationNav(result.page, result.totalPages, hrefFor, 'Notifications pages'));
    parts.push('</div>');
    return parts.join('');
  }
};

function card(n: NotificationRow, o: { esc: (s: string) => string; basePath: string; csrf: string; canManage: boolean }): string {
  const { esc } = o;
  // An unreadable date (a hand-edited file) shows a dash: toISOString throws on one (#3103).
  const when = (d: Date | string): string => {
    const date = new Date(d);
    return Number.isNaN(date.getTime()) ? '—' : `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  };
  const tone = n.state === 'active' ? (LEVEL_CLASS[n.level] ?? 'info') : 'secondary';
  const faded = n.state === 'active' ? '' : ' opacity-75';
  const badges = [
    n.type ? `<span class="badge bg-secondary ms-2">${esc(n.type)}</span>` : '',
    n.state === 'expired' && n.expiresAt ? `<span class="badge bg-danger ms-2">Expired: ${esc(when(n.expiresAt))}</span>` : '',
    n.state === 'active' && n.expiresAt ? `<span class="badge bg-warning text-dark ms-2">Expires: ${esc(when(n.expiresAt))}</span>` : '',
    n.state === 'resolved'
      ? `<span class="badge bg-success ms-2">Resolved${n.resolvedAt ? `: ${esc(when(n.resolvedAt))}` : ''}${n.resolvedBy ? ` by ${esc(n.resolvedBy)}` : ''}</span>`
      : ''
  ].join('');
  const lock = o.canManage ? '' : ` disabled aria-disabled="true" title="${esc(READ_ONLY_TITLE)}"`;
  const box = o.csrf && n.dismissable
    ? `<input type="checkbox" class="form-check-input mt-1 me-3" name="ids" value="${esc(n.id)}" aria-label="Select ${esc(n.title)}"${lock}>`
    : '';
  const dismiss = o.csrf && n.dismissable
    ? `<button type="submit" class="btn btn-sm btn-outline-secondary" formaction="${esc(o.basePath)}/${encodeURIComponent(n.id)}/dismiss" title="Dismiss notification"${lock}>`
      + '<i class="fas fa-times"></i> Dismiss</button>'
    : '';
  return `<div class="alert alert-${tone} border-0 mb-3${faded}" data-notification="${esc(n.id)}">`
    + '<div class="d-flex justify-content-between align-items-start">'
    + `${box}<div class="flex-grow-1"><h6 class="alert-heading mb-1">${esc(n.title)}</h6>`
    + `<p class="mb-1" style="white-space: pre-line">${esc(n.message)}</p>`
    + `<small class="text-muted"><i class="fas fa-clock"></i> ${esc(when(n.createdAt))}${badges}</small></div>`
    + `<div class="ms-3">${dismiss}</div></div></div>`;
}

export default NotificationsPlugin;
