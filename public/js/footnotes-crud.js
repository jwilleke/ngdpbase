/**
 * Add, edit and delete controls for a page's footnotes (#1733).
 *
 * FootnotesPlugin writes, for an editor,
 *
 *   <div id="footnote-list-host" data-page-uuid="abc-123"
 *        data-footnote-page="Page Name">...</div>
 *   <form id="footnote-add-form">...</form>
 *
 * and loads this file after them. The file is the same for every page, so a
 * `script-src 'self'` allows it with no per-response nonce: the rendered HTML
 * is cached and could not carry one (#1705). It replaces an inline script that
 * pasted the uuid and name into its own text.
 *
 * The data stays on the host element because the list refresh (#590) swaps only
 * its innerHTML. Every request names the page (#1839): a vault page's footnotes
 * are found in its vault, and its uuid alone says nothing about where it is.
 */
(function () {
  var host = document.getElementById('footnote-list-host');
  if (!host) return;
  var uuid = host.getAttribute('data-page-uuid');
  var pageName = host.getAttribute('data-footnote-page');
  // No uuid or no page name: do nothing rather than call /api/footnotes/undefined.
  if (!uuid || !pageName) return;
  if (host.getAttribute('data-footnotes-bound')) return;
  host.setAttribute('data-footnotes-bound', '1');

  var form = document.getElementById('footnote-add-form');
  var base = '/api/footnotes/' + encodeURIComponent(uuid);
  var query = '?page=' + encodeURIComponent(pageName);

  function refreshList() {
    return fetch(base + '/html' + query)
      .then(function (r) { return r.text(); })
      .then(function (html) { host.innerHTML = html; })
      .catch(function () { /* swallow; the reader sees the stale list until the next view */ });
  }

  // #709: state-changing requests must carry the CSRF token (#663 app-wide
  // middleware). A bare fetch() got a text/plain 403 that r.json() then choked
  // on. csrfFetch adds X-CSRF-Token.
  function send(url, init) {
    return (window.csrfFetch || fetch)(url, init);
  }

  function resetForm() {
    if (!form) return;
    form.reset();
    form.dataset.editId = '';
    var submitBtn = form.querySelector('button[type=submit]');
    if (submitBtn) submitBtn.textContent = 'Add Footnote';
  }

  // Single submit handler: POST to add, PUT when editing.
  if (form) {
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var editId = form.dataset.editId;
      var display = form.querySelector('[name=display]').value.trim();
      var url = form.querySelector('[name=url]').value.trim();
      var note = form.querySelector('[name=note]').value.trim();
      var isEdit = !!editId;
      var target = (isEdit ? base + '/' + encodeURIComponent(editId) : base) + query;
      send(target, {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ display: display, url: url, note: note })
      }).then(function (r) { return r.json(); }).then(function (d) {
        if (d.success) {
          resetForm();
          return refreshList();
        }
        alert(d.error || 'Failed');
      }).catch(function () { alert(isEdit ? 'Failed to update footnote.' : 'Failed to add footnote.'); });
    });
  }

  // Delegated click handlers survive the list swap.
  host.addEventListener('click', function (e) {
    var target = e.target;
    if (!(target instanceof Element)) return;

    var delBtn = target.closest('.footnote-delete-btn');
    if (delBtn) {
      var id = delBtn.dataset.id;
      if (!confirm('Delete footnote [' + id + ']?')) return;
      send(base + '/' + encodeURIComponent(id) + query, { method: 'DELETE' })
        .then(function (r) { return r.json(); }).then(function (d) {
          if (d.success) return refreshList();
          alert(d.error || 'Failed');
        })
        .catch(function () { alert('Failed to delete footnote.'); });
      return;
    }

    var editBtn = target.closest('.footnote-edit-btn');
    if (editBtn && form) {
      form.querySelector('[name=display]').value = editBtn.dataset.display || '';
      form.querySelector('[name=url]').value = editBtn.dataset.url || '';
      form.querySelector('[name=note]').value = editBtn.dataset.note || '';
      form.dataset.editId = editBtn.dataset.id;
      var submitBtn = form.querySelector('button[type=submit]');
      if (submitBtn) submitBtn.textContent = 'Save Changes';
      form.scrollIntoView({ behavior: 'smooth' });
    }
  });
})();
