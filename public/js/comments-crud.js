/**
 * Add and delete controls for a page's comments (#1733).
 *
 * CommentsPlugin writes
 *
 *   <section class="page-comments">
 *     <div id="comment-list-host" data-page-uuid="abc-123"
 *          data-page-name="Page Name">...</div>
 *     <form class="comment-form">...</form>
 *   </section>
 *
 * and loads this file after them. The file is the same for every page, so a
 * `script-src 'self'` allows it with no per-response nonce: the rendered HTML
 * is cached and could not carry one (#1705). It replaces an inline script and
 * the inline onsubmit and onclick handlers that called its globals.
 *
 * The data stays on the host element because the list refresh (#590) swaps only
 * its innerHTML, and the delete listener is delegated on the host so it survives
 * the swap. Every request names the page (#1839): a vault page's comments are
 * found in its vault, and its uuid alone says nothing about where it is.
 */
(function () {
  var host = document.getElementById('comment-list-host');
  if (!host) return;
  var uuid = host.getAttribute('data-page-uuid');
  var pageName = host.getAttribute('data-page-name');
  // No uuid or no page name: do nothing rather than call /api/comments/undefined.
  if (!uuid || !pageName) return;
  if (host.getAttribute('data-comments-bound')) return;
  host.setAttribute('data-comments-bound', '1');

  var section = host.closest('section.page-comments');
  var form = section ? section.querySelector('.comment-form') : null;
  var base = '/api/comments/' + encodeURIComponent(uuid);
  var query = '?page=' + encodeURIComponent(pageName);

  function refreshList() {
    return fetch(base + '/html' + query)
      .then(function (r) { return r.text(); })
      .then(function (html) { host.innerHTML = html; })
      .catch(function () { /* swallow; the reader sees the stale list until the next view */ });
  }

  // #727: comment add and delete are state-changing — they need the CSRF token
  // (#663 app-wide middleware). csrfFetch injects X-CSRF-Token; without it the
  // request gets a text/plain 403 that r.json() then chokes on.
  function send(url, init) {
    return (window.csrfFetch || fetch)(url, init);
  }

  if (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var input = form.querySelector('.comment-input');
      var content = input.value.trim();
      if (!content) return;
      send(base + query, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: content })
      }).then(function (r) { return r.json(); }).then(function (data) {
        if (data.success) { input.value = ''; return refreshList(); }
        alert(data.error || 'Failed to post comment.');
      }).catch(function () { alert('Failed to post comment.'); });
    });
  }

  host.addEventListener('click', function (e) {
    var target = e.target;
    if (!(target instanceof Element)) return;
    var btn = target.closest('.comment-delete-btn');
    if (!btn) return;
    var id = btn.getAttribute('data-comment-id');
    if (!id) return;
    if (!confirm('Delete this comment?')) return;
    send(base + '/' + encodeURIComponent(id) + query, { method: 'DELETE' })
      .then(function (r) { return r.json(); }).then(function (data) {
        if (data.success) return refreshList();
        alert(data.error || 'Failed to delete comment.');
      })
      .catch(function () { alert('Failed to delete comment.'); });
  });
})();
