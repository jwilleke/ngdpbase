/**
 * Behaviour for the Notifications plugin (#3059). Plain progressive enhancement:
 * the list, filters, pagination and forms all work without it.
 *  - "Select this page" ticks or clears every checkbox on the page.
 *  - A button with data-confirm asks before it submits: confirm-submit.js (loaded by the layout) does that.
 *  - A list with data-refresh-seconds reloads itself, unless a notice is ticked.
 */
(function () {
  'use strict';

  document.addEventListener('change', function (event) {
    var box = event.target;
    if (!box || !box.matches || !box.matches('[data-notifications-select-all]')) return;
    var root = box.closest('[data-notifications]');
    if (!root) return;
    root.querySelectorAll('input[type="checkbox"][name="ids"]').forEach(function (item) {
      if (!item.disabled) item.checked = box.checked;
    });
  });

  function startRefresh() {
    var root = document.querySelector('[data-notifications][data-refresh-seconds]');
    if (!root) return;
    var seconds = parseInt(root.getAttribute('data-refresh-seconds'), 10);
    if (seconds > 0) {
      setInterval(function () {
        if (!document.querySelector('[data-notifications] input[name="ids"]:checked')) window.location.reload();
      }, seconds * 1000);
    }
  }

  // Loaded from <head>: wait until the list has been parsed.
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startRefresh);
  else startRefresh();
})();
