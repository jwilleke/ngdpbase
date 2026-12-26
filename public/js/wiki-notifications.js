/**
 * Behaviour for the Notifications plugin (#3059). Plain progressive enhancement:
 * the list, filters, pagination and forms all work without it.
 *  - "Select this page" ticks or clears every checkbox on the page.
 *  - A button with data-confirm asks before it submits.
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

  document.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('[data-confirm]') : null;
    if (!button || !button.closest('[data-notifications]')) return;
    if (!window.confirm(button.getAttribute('data-confirm'))) event.preventDefault();
  });

  var root = document.querySelector('[data-notifications][data-refresh-seconds]');
  if (root) {
    var seconds = parseInt(root.getAttribute('data-refresh-seconds'), 10);
    if (seconds > 0) {
      setInterval(function () {
        if (!document.querySelector('[data-notifications] input[name="ids"]:checked')) window.location.reload();
      }, seconds * 1000);
    }
  }
})();
