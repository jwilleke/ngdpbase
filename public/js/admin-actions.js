/**
 * Runs the buttons and select boxes of ten admin screens (#1704 slices 3 and 5):
 * the dashboard, the audit log, the required-pages sync, organizations, users,
 * calendar, convert, diff, attachments and logs. A control carries
 * the name of its action:
 *
 *   <button data-action="clearCache">Clear Cache</button>
 *   <button data-action="syncByStatus" data-arg="new">Sync all new</button>
 *   <button data-action="viewLogDetails" data-log-id="42">Details</button>
 *   <input type="checkbox" data-change-action="selectAll">
 *
 * and the values it needs as data attributes:
 *
 *   data-arg        one string argument; for selectAll it is "true" or "false"
 *   data-log-id     the audit log id (viewLogDetails)
 *   data-calendar-id, data-event-id, data-workflow   the calendar screen's ids
 *   data-input-action   like data-action, run on typing in the control
 *   data-prevent-default   stop a link navigating
 *
 * This replaces inline `onclick=` and `onchange=` handlers, which a strict
 * script-src blocks (#1489). Loaded by each screen as a same-origin file with
 * `defer`, so it needs no CSP nonce.
 *
 * Each screen has its own list of names. The page says which it is in
 * `data-page` on the script tag (dashboard, audit, requiredPages, organizations,
 * users, calendar, convert, diff, attachments or logs), and only
 * that page's names run: a name defined for one admin screen cannot be called
 * from another, even if a control carrying it got into the markup. With no
 * page, or one not listed here, nothing runs. Anything else in data-action
 * does nothing, including names such as `constructor`.
 *
 * The function is looked up when the click happens, not when this file loads:
 * the screens define theirs in an inline script further down the page. A name
 * in the list that the page has not defined does nothing. The listeners are
 * on document, so controls added later and a click on an icon inside a
 * control work. A disabled control runs nothing. A checkbox passes the state
 * of the control that fired, so two select-all boxes on one page do not read
 * each other.
 *
 * A name with a dot (calAdmin.openEditModal) is a method of an object the page
 * puts on window; only the methods the table lists run. An entry that is an
 * object with `call` runs that built-in on the control instead of a page
 * function (reload, removing the contact-point row the control sits in).
 *
 * Kinds: plain = no argument; arg = data-arg as a string; flag = data-arg
 * === 'true'; logId = data-log-id; checked = the control's own checked state;
 * self = the control itself; calendar kinds read their ids as strings.
 */
(function () {
  var NONE = function () { return []; };
  var ARG = function (el) { return [el.getAttribute('data-arg')]; };
  var FLAG = function (el) { return [el.getAttribute('data-arg') === 'true']; };
  var LOG_ID = function (el) { return [el.getAttribute('data-log-id')]; };
  var CHECKED = function (el) { return [!!el.checked]; };
  var SELF = function (el) { return [el]; };
  var CAL_ID = function (el) { return [el.getAttribute('data-calendar-id')]; };
  var EVENT_ID = function (el) { return [el.getAttribute('data-event-id')]; };
  var EVENT_WORKFLOW = function (el) { return [el.getAttribute('data-event-id'), el.getAttribute('data-workflow')]; };
  var RELOAD = { call: function () { window.location.reload(); } };
  var REMOVE_ROW = {
    call: function (el) {
      var row = el.closest('.contact-point-item');
      if (row) row.remove();
    }
  };

  var PAGES = {
    dashboard: {
      click: {
        reindexPages: NONE,
        rebuildPages: NONE,
        dashboardMediaRescan: NONE,
        dashboardMediaRebuild: NONE,
        confirmRestart: NONE,
        clearCache: NONE
      },
      change: {}
    },
    audit: {
      click: {
        refreshAuditLogs: NONE,
        exportAuditLogs: NONE,
        applyFilters: NONE,
        clearFilters: NONE,
        viewLogDetails: LOG_ID
      },
      change: { applyFilters: NONE }
    },
    requiredPages: {
      click: {
        adoptUuidAll: NONE,
        reconcileAllMismatches: NONE,
        syncByStatus: ARG,
        syncSelected: NONE,
        syncAddonOutdated: NONE,
        selectAll: FLAG,
        renderModalDiff: ARG
      },
      change: { selectAll: CHECKED, selectAllAddon: CHECKED }
    },
    organizations: {
      click: {
        addContactPoint: NONE,
        addEditContactPoint: NONE,
        copySchema: NONE,
        removeContactPoint: SELF,
        removeContactPointRow: REMOVE_ROW
      },
      change: {}
    },
    users: {
      click: { clearUserFilters: NONE },
      change: { filterUsers: NONE },
      input: { filterUsers: NONE }
    },
    calendar: {
      click: {
        'calAdmin.openCreateModal': CAL_ID,
        'calAdmin.openEditModal': EVENT_ID,
        'calAdmin.deleteEvent': EVENT_WORKFLOW
      },
      change: {}
    },
    convert: { click: {}, change: {} },
    diff: { click: { switchFormat: ARG }, change: {} },
    attachments: { click: { rebuildAttachments: NONE }, change: {} },
    logs: { click: { reload: RELOAD }, change: {} }
  };

  var has = Object.prototype.hasOwnProperty;

  function pageName() {
    var script = document.currentScript || document.querySelector('script[src*="admin-actions.js"]');
    return script ? script.getAttribute('data-page') : null;
  }

  var page = pageName();
  var table = page && has.call(PAGES, page) ? PAGES[page] : null;
  if (!table) return;

  function run(event, attribute, actions) {
    var start = event.target;
    if (!start || !start.closest) return;
    var el = start.closest('[' + attribute + ']');
    if (!el || el.disabled) return;
    var name = el.getAttribute(attribute);
    if (!has.call(actions, name)) return;
    if (el.hasAttribute('data-prevent-default')) event.preventDefault();
    var entry = actions[name];
    if (typeof entry !== 'function') {
      entry.call(el);
      return;
    }
    var owner = window;
    var key = name;
    var dot = name.indexOf('.');
    if (dot > 0) {
      owner = window[name.slice(0, dot)];
      key = name.slice(dot + 1);
      if (!owner || (typeof owner !== 'object' && typeof owner !== 'function')) return;
    }
    var fn = owner[key];
    if (typeof fn !== 'function') return;
    fn.apply(owner, entry(el));
  }

  document.addEventListener('click', function (event) {
    run(event, 'data-action', table.click);
  });

  document.addEventListener('change', function (event) {
    run(event, 'data-change-action', table.change);
  });

  document.addEventListener('input', function (event) {
    run(event, 'data-input-action', table.input || {});
  });
})();
