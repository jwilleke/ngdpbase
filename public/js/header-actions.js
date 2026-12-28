/**
 * Runs the header's buttons and menu items (#1704 slice 2). A control carries
 * the name of its action:
 *
 *   <a href="#" data-action="showPageInfo" data-prevent-default>Page Information</a>
 *
 * and the values it needs as data attributes:
 *
 *   data-pin-url, data-pin-title, data-pin-page   addPinnedItem / removePinnedItem
 *   data-copy                                     copyText
 *   data-prevent-default                          stop the link navigating (it used `return false`)
 *   data-hide-offcanvas                           hide the enclosing offcanvas after the action
 *
 * This replaces inline `onclick=` handlers, which a strict script-src blocks
 * (#1489). Loaded by the page layout (header.ejs) as a same-origin file with
 * `defer`, so it needs no CSP nonce.
 *
 * Only the names in ACTIONS run; anything else in data-action does nothing.
 * The function is looked up when the click happens, not when this file loads:
 * some are defined by scripts further down the page or on some pages only.
 * A name in the table that the page has not defined does nothing.
 * The listener is on document, so controls added later (the page-info dialog)
 * and a click on an icon inside a control work.
 */
(function () {
  // Each entry builds the call from the control. The functions themselves
  // (header.ejs, my-links.js, theme-manager.js) are unchanged.
  var ACTIONS = {
    cycleTheme: function () {
      var tm = window.themeManager;
      return tm && typeof tm.cycleTheme === 'function' ? function () { tm.cycleTheme(); } : null;
    },
    showUploadFile: plain('showUploadFile'),
    toggleLeftMenu: plain('toggleLeftMenu'),
    saveEditForm: plain('saveEditForm'),
    deletePageFromNavbar: plain('deletePageFromNavbar'),
    showPageInfo: plain('showPageInfo'),
    showPageHistory: plain('showPageHistory'),
    showPageSource: plain('showPageSource'),
    showPageStats: plain('showPageStats'),
    openBrowseFiles: plain('openBrowseFiles'),
    ngdpNcmConvertOpen: plain('ngdpNcmConvertOpen'),
    copyPageInfo: plain('copyPageInfo'),
    copyText: withArgs('copyText', function (el) { return [el.getAttribute('data-copy')]; }),
    removePinnedItem: withArgs('removePinnedItem', function (el) { return [el.getAttribute('data-pin-url')]; }),
    addPinnedItem: withArgs('addPinnedItem', function (el) {
      var args = [el.getAttribute('data-pin-url'), el.getAttribute('data-pin-title')];
      if (el.hasAttribute('data-pin-page')) args.push(el.getAttribute('data-pin-page'));
      return args;
    })
  };

  function lookup(name) {
    var fn = window[name];
    return typeof fn === 'function' ? fn : null;
  }

  function plain(name) {
    return function () {
      var fn = lookup(name);
      return fn ? function () { fn(); } : null;
    };
  }

  function withArgs(name, argsOf) {
    return function (el) {
      var fn = lookup(name);
      return fn ? function () { fn.apply(window, argsOf(el)); } : null;
    };
  }

  function hideOffcanvas(el) {
    var oc = el.closest('.offcanvas');
    var bs = window.bootstrap;
    var instance = oc && bs && bs.Offcanvas && bs.Offcanvas.getInstance(oc);
    if (instance) instance.hide();
  }

  document.addEventListener('click', function (event) {
    var start = event.target;
    if (!start || !start.closest) return;
    var el = start.closest('[data-action]');
    if (!el) return;
    var name = el.getAttribute('data-action');
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, name)) return;
    // A link that used `return false` stays put even when its function is
    // not there; a plain link or button is left alone.
    if (el.hasAttribute('data-prevent-default')) event.preventDefault();
    var run = ACTIONS[name](el);
    if (!run) return;
    run();
    if (el.hasAttribute('data-hide-offcanvas')) hideOffcanvas(el);
  });
})();
