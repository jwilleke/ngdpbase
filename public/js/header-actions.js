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
 *   data-copy-path                                copyText of the page origin plus this path (one `/`, not `//`)
 *   data-prevent-default                          stop the link navigating (it used `return false`)
 *   data-hide-offcanvas                           hide the enclosing offcanvas after the action
 *
 * Built-in actions (#1704 step 6): historyBack, windowClose, windowPrint, reloadPage and
 * selectSelf (select the text of the input that was clicked) need no page function.
 *
 * Two more kinds of control (#1704 step 4):
 *
 *   <select data-change-action="navigateToValue">   goes to the chosen option's value when it is on this origin
 *   <img data-img-fallback>                         on a load error hides the image and shows the next element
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
    historyBack: builtin(function () { window.history.back(); }),
    windowClose: builtin(function () { window.close(); }),
    windowPrint: builtin(function () { window.print(); }),
    reloadPage: builtin(function () { window.location.reload(); }),
    selectSelf: builtin(function (el) { if (typeof el.select === 'function') el.select(); }),
    // A link that only has to stay put, such as a bookmarklet to drag to the toolbar.
    stayPut: builtin(function () {}),
    deletePage: plain('deletePage'),
    resetPreferences: plain('resetPreferences'),
    copyPageContent: plain('copyPageContent'),
    showView: withArgs('showView', function (el) { return [el.getAttribute('data-arg')]; }),
    openEmojiPicker: plain('openEmojiPicker'),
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
    copyText: withArgs('copyText', function (el) {
      if (!el.hasAttribute('data-copy-path')) return [el.getAttribute('data-copy')];
      var path = el.getAttribute('data-copy-path');
      // One leading slash only: `//host` and `/\host` are not paths on this site.
      return /^\/(?![\/\\])/.test(path) ? [window.location.origin + path] : null;
    }),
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

  // A browser call that needs no page function, run on the control that was clicked.
  function builtin(call) {
    return function (el) { return function () { call(el); }; };
  }

  function withArgs(name, argsOf) {
    return function (el) {
      var fn = lookup(name);
      var args = fn ? argsOf(el) : null;
      return args ? function () { fn.apply(window, args); } : null;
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

  // A sort menu: each option's value is an address. Resolve it against this page and
  // go only to http(s) on this origin, so a `javascript:` or other-site value does nothing.
  var CHANGE_ACTIONS = {
    navigateToValue: function (el) {
      var target;
      try {
        target = new URL(el.value, window.location.href);
      } catch (e) {
        return;
      }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
      if (target.origin !== window.location.origin) return;
      window.location.href = target.href;
    }
  };

  document.addEventListener('change', function (event) {
    var start = event.target;
    if (!start || !start.closest) return;
    var el = start.closest('[data-change-action]');
    if (!el) return;
    var name = el.getAttribute('data-change-action');
    if (!Object.prototype.hasOwnProperty.call(CHANGE_ACTIONS, name)) return;
    CHANGE_ACTIONS[name](el);
  });

  // A card image that fails to load shows the icon after it. An error event does not
  // bubble, so this listens in the capture phase.
  function showFallback(img) {
    img.style.display = 'none';
    var next = img.nextElementSibling;
    if (next) next.style.display = 'flex';
  }

  document.addEventListener('error', function (event) {
    var img = event.target;
    if (img && img.tagName === 'IMG' && img.hasAttribute('data-img-fallback')) showFallback(img);
  }, true);

  function isSvg(img) {
    var src = img.getAttribute('src') || '';
    return /^data:image\/svg/i.test(src) || /\.svg($|[?#])/i.test(src);
  }

  // This file is deferred, so an image can have failed before the listener existed.
  // For one already complete, decode() tells a broken image from a good one. A valid
  // SVG with no intrinsic size also has naturalWidth 0, so that test alone is not used
  // when decode() is missing and the source is an SVG.
  function sweep() {
    var imgs = document.querySelectorAll('img[data-img-fallback]');
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        if (!img.complete) return;
        if (typeof img.decode === 'function') {
          img.decode().catch(function () { showFallback(img); });
        } else if (img.naturalWidth === 0 && !isSvg(img)) {
          showFallback(img);
        }
      })(imgs[i]);
    }
  }
  sweep();
})();
