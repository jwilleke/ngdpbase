/**
 * Remembers which tab of a [{Tab}] set a reader picked, and shows it again on
 * the next visit (#1733).
 *
 * TabsPlugin writes, on each tab set's wrapper,
 *
 *   <div class="ngdp-tabs" id="tabs-k3j9x2" data-tab-uid="k3j9x2"
 *        data-tab-storage-key="ngdp-tab-Page-k3j9x2">
 *
 * and loads this file after it. The file is the same for every page, so it is
 * a static file a `script-src 'self'` allows, with no per-response nonce: the
 * rendered HTML is cached and could not carry one (#1705). It replaces an
 * inline script that pasted the key into its own text.
 *
 * The tag is neither defer nor async, so it runs where it is written. The
 * restore waits for DOMContentLoaded, because Bootstrap loads at the end of
 * the page (views/footer.ejs) and its tab click handler is not bound before
 * then. It may be loaded once per tab set; a wrapper already bound is skipped.
 */
(function () {
  function bind(wrapper) {
    if (wrapper.getAttribute('data-tab-persist-bound')) return;
    wrapper.setAttribute('data-tab-persist-bound', '1');

    var key = wrapper.getAttribute('data-tab-storage-key');
    var uid = wrapper.getAttribute('data-tab-uid');
    var prefix = '#pane-' + uid + '-';

    var saved = null;
    try { saved = window.localStorage.getItem(key); } catch (e) { /* storage blocked: show the first tab */ }
    if (saved) {
      var button = document.getElementById('tab-' + uid + '-' + saved);
      if (button) button.click();
    }

    wrapper.querySelectorAll('.nav-link').forEach(function (btn) {
      btn.addEventListener('shown.bs.tab', function () {
        try {
          window.localStorage.setItem(key, btn.getAttribute('data-bs-target').replace(prefix, ''));
        } catch (e) { /* storage blocked: nothing to save to */ }
      });
    });
  }

  function bindAll() {
    document.querySelectorAll('.ngdp-tabs[data-tab-storage-key]').forEach(bind);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bindAll);
  else bindAll();
})();
