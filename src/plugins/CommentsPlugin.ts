import type { SimplePlugin, PluginContext, PluginParams, PluginFormatters } from './types.js';
import { subjectMayDo } from '../utils/subjectMayDo.js';
import type CommentManager from '../managers/CommentManager.js';
import type { PageComment } from '../types/Comment.js';
import { renderUntrustedInline } from '../utils/renderUntrustedInline.js';
import { ANONYMOUS_SUBJECT } from '../managers/UserManager.js';
import type { ActorContext } from '../context/ActorContext.js';

/** Engine shape the untrusted-inline profile needs; kept loose for tests. */
type WikiEngineLike = { getManager: (name: string) => unknown };

function formatDate(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/**
 * Render just the inner comment-list HTML for a page. Shared between the
 * plugin output and the `GET /api/comments/:uuid/html` endpoint added in #590.
 *
 * Returns either a `<div class="comment-list">…</div>` or a "no comments yet"
 * paragraph — never wraps in the outer `<section>` or container.
 */
export async function renderCommentListHtml(
  f: PluginFormatters,
  comments: PageComment[],
  isAuthenticated: boolean,
  /** Whether the viewer wrote a comment: `CommentManager.isAuthor` with their context (#2041). */
  isOwn: (comment: PageComment) => Promise<boolean>,
  isAdmin: boolean,
  _pageUuid: string,
  engine?: WikiEngineLike
): Promise<string> {
  const { escapeHtml } = f;
  if (comments.length === 0) {
    return '<p class="no-comments"><em>No comments yet.</em></p>';
  }
  const parts: string[] = ['<div class="comment-list">'];
  for (const c of comments) {
    const canDelete = isAdmin || (isAuthenticated && await isOwn(c));
    // #1123: comment bodies render through the untrusted-inline profile —
    // CommonMark formatting, plugin/variable syntax inert, SecurityFilter
    // forced on. Without an engine (or on any failure inside the profile)
    // this degrades to the pre-#1123 escaped text, never to raw HTML.
    const body = engine
      ? await renderUntrustedInline(f, c.content, engine as never)
      : escapeHtml(c.content).replace(/\n/g, '<br>');
    parts.push(`<div class="comment" id="comment-${escapeHtml(c.id)}">`);
    parts.push('  <div class="comment-meta">');
    parts.push(`    <span class="comment-author">${escapeHtml(c.authorDisplayName)}</span>`);
    parts.push(`    <span class="comment-date">${formatDate(c.createdAt)}</span>`);
    if (canDelete) {
      parts.push(`    <button class="comment-delete-btn btn btn-sm btn-outline-danger ms-2" data-comment-id="${escapeHtml(c.id)}">Delete</button>`);
    }
    parts.push('  </div>');
    parts.push(`  <div class="comment-body">${body}</div>`);
    parts.push('</div>');
  }
  parts.push('</div>');
  return parts.join('\n');
}

const CommentsPlugin: SimplePlugin = {
  name: 'CommentsPlugin',
  description: 'Displays page comments and a submission form for authenticated users',
  author: 'ngdpbase',
  version: '1.0.0',

  async execute(context: PluginContext, params: PluginParams): Promise<string> {
    const { parseBoolParam, escapeHtml } = context.formatters;
    const engine = context.engine;
    if (!engine) return '';

    const commentManager = engine.getManager('CommentManager') as CommentManager | undefined;
    if (!commentManager || !commentManager.isEnabled()) return '';

    const pageMetadata = context.pageMetadata as { uuid?: string } | undefined;
    const pageUuid = pageMetadata?.uuid;
    if (!pageUuid) return '';

    const userContext = context.userContext as {
      isAuthenticated?: boolean;
      username?: string;
      displayName?: string;
      name?: string;
      roles?: string[];
    } | undefined;

    const isAuthenticated = userContext?.isAuthenticated === true;
    const username = userContext?.username ?? '';
    const displayName = userContext?.displayName ?? userContext?.name ?? username;
    // #1198: the delete-anyone affordance mirrors the route's own gate — policy, not a role name.
    const isAdmin = await subjectMayDo(engine, userContext as never, 'admin-system');

    const noheader = parseBoolParam(params?.['noheader'], false);

    // #1839: the page's name says where its comments are — a vault page's are
    // in its vault, and a locked vault shows none rather than failing the page.
    const pageName = context.pageName || pageUuid;
    let comments: PageComment[];
    try {
      // #1951: comments turned off for this page are kept, and hidden.
      if (!await commentManager.isAllowedOn({ name: pageName, uuid: pageUuid }, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext, context.pageMetadata as Record<string, unknown> | undefined)) return '';
      comments = await commentManager.getComments({ name: pageName, uuid: pageUuid }, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext);
    } catch {
      return '';
    }

    const parts: string[] = ['<section class="page-comments">'];
    if (!noheader) parts.push('<h2>Comments</h2>');

    // Wrap the list in a stable container so #590 can swap its innerHTML
    // after add/delete instead of doing a full page reload.
    parts.push(`<div id="comment-list-host" data-page-uuid="${escapeHtml(pageUuid)}" data-page-name="${escapeHtml(pageName)}">`);
    const listHtml = await renderCommentListHtml(context.formatters, comments, isAuthenticated, (c) => commentManager.isAuthor(c, (userContext ?? ANONYMOUS_SUBJECT) as ActorContext), isAdmin, pageUuid, engine);
    parts.push(listHtml);
    parts.push('</div>');

    // #1198: the add-comment form is offered to whoever policy lets comment.
    const canComment = await subjectMayDo(engine, userContext as never, 'comment-create');
    if (canComment) {
      parts.push('<form class="comment-form mt-3">');
      parts.push('  <div class="mb-2">');
      parts.push(`    <label class="form-label">Add a comment (as <strong>${escapeHtml(displayName)}</strong>)</label>`);
      parts.push('    <textarea class="form-control comment-input" name="content" rows="3" maxlength="2000" required placeholder="Write your comment…"></textarea>');
      parts.push('  </div>');
      parts.push('  <button type="submit" class="btn btn-sm btn-primary">Post Comment</button>');
      parts.push('</form>');
    } else {
      parts.push('<p class="comment-login-prompt mt-2"><em>You must be logged in to post a comment.</em></p>');
    }
    // #1733: the add and delete code is a static file, so the cached HTML holds
    // no script body for a strict script-src (#1705) to block. It is loaded for
    // a reader who may comment or who has a delete button to work (#1198: the
    // two are decided apart); the file does nothing without the host's data.
    // #1839: every request it makes names the page (the host's data-page-name).
    if (canComment || listHtml.includes('<button class="comment-delete-btn')) {
      parts.push('<script src="/js/comments-crud.js"></script>');
    }

    parts.push('</section>');
    return parts.join('\n');
  }
};

export default CommentsPlugin;
