/**
 * WikiSearchBar — the client half of the shared search bar (#2302).
 *
 * The markup `views/_search-bar.ejs` renders is the contract: each menu is a
 * <select data-sb-key> naming its typed key, so the same script serves
 * /search and /media/search (#3105) without knowing either.
 *
 * The box and the menus stay in sync both ways (Jim, 2026-12-26): choosing a
 * menu item writes `key:value` into the box, typing it selects the item, and
 * deleting it clears the menu. A word whose key no menu has stays search text.
 * The box is kept in the web address as `q`, Full text as `searchIn=all`, by
 * history.replaceState; density is not, since it is kept per person.
 *
 * The page listens for `search-bar:change` on the bar, asks params(root) for
 * the API query, and hands the answer to setResult(root, answer) for Count
 * and the menus filled from `facets`. Old bookmarks (`types=`, `tab=`,
 * `category=`, `keywords=`) are turned into the typed form once, on load.
 */
(function (global) {
    'use strict';

    var DENSITY_KEY = 'search-density';
    var TYPING_PAUSE_MS = 350;
    var TOKEN = /([A-Za-z][\w-]*):(?:"([^"]*)"?|(\S+))|(\S+)/g;

    var WikiSearchBar = {};

    function menusOf(root) {
        return Array.prototype.slice.call(root.querySelectorAll('select[data-sb-key]'));
    }

    function menuFor(root, key) {
        return root.querySelector('select[data-sb-key="' + key + '"]');
    }

    function optionFor(select, value) {
        var wanted = String(value).toLowerCase();
        return Array.prototype.find.call(select.options, function (o) {
            return o.value !== '' && o.value.toLowerCase() === wanted;
        }) || null;
    }

    /**
     * The box's text as filters and search text. A key no menu has, or a
     * value a fixed menu (Source, sort) does not offer, stays as text.
     */
    WikiSearchBar.parse = function (text, root) {
        var filters = {};
        var words = [];
        var m;
        TOKEN.lastIndex = 0;
        while ((m = TOKEN.exec(String(text || ''))) !== null) {
            if (m[4] !== undefined) { words.push(m[4]); continue; }
            var key = m[1].toLowerCase();
            var value = m[2] !== undefined ? m[2] : m[3];
            var select = menuFor(root, key);
            var known = select && value !== '' &&
                (!select.hasAttribute('data-sb-fixed') || optionFor(select, value));
            if (!known) { words.push(m[0]); continue; }
            var option = optionFor(select, value);
            filters[key] = option ? option.value : value;
        }
        return { filters: filters, text: words.join(' ') };
    };

    /** Filters and text back as the box shows them: menu order, then the text. */
    WikiSearchBar.format = function (filters, text, root) {
        var parts = [];
        menusOf(root).forEach(function (select) {
            var key = select.getAttribute('data-sb-key');
            var value = filters[key];
            if (!value) return;
            parts.push(key + ':' + (/[\s"]/.test(value) ? '"' + value.replace(/"/g, '') + '"' : value));
        });
        if (text) parts.push(text);
        return parts.join(' ');
    };

    function input(root) { return root.querySelector('[data-sb-input]'); }
    function fullText(root) { return root.querySelector('[data-sb-fulltext]'); }

    /** Select what the box says in every menu; a typed value a menu does not list yet is added to it. */
    function syncMenus(root) {
        var filters = WikiSearchBar.parse(input(root).value, root).filters;
        menusOf(root).forEach(function (select) {
            var value = filters[select.getAttribute('data-sb-key')];
            Array.prototype.slice.call(select.querySelectorAll('option[data-sb-typed]')).forEach(function (o) {
                if (!value || o.value !== value) o.remove();
            });
            if (!value) {
                var fallback = select.querySelector('option[data-sb-default]');
                select.value = fallback ? fallback.value : '';
                return;
            }
            if (!optionFor(select, value)) {
                var typed = select.ownerDocument.createElement('option');
                typed.value = value;
                typed.textContent = value;
                typed.setAttribute('data-sb-typed', '');
                select.appendChild(typed);
            }
            select.value = optionFor(select, value).value;
        });
    }

    /** The web address for what the bar holds: the box as `q`, Full text as `searchIn=all`. */
    function writeAddress(root) {
        var params = new URLSearchParams();
        var q = input(root).value.trim();
        if (q) params.set('q', q);
        var ft = fullText(root);
        if (ft && ft.checked) params.set('searchIn', 'all');
        var qs = params.toString();
        global.history.replaceState(null, '', global.location.pathname + (qs ? '?' + qs : ''));
    }

    function changed(root) {
        clearTimeout(root._sbTimer);
        root.dispatchEvent(new CustomEvent('search-bar:change', { bubbles: true }));
    }

    /** The API query for what the bar holds, in menu order, then Full text. */
    WikiSearchBar.params = function (root) {
        var parsed = WikiSearchBar.parse(input(root).value, root);
        var params = new URLSearchParams();
        if (parsed.text) params.set('q', parsed.text);
        menusOf(root).forEach(function (select) {
            var value = parsed.filters[select.getAttribute('data-sb-key')];
            var option = value ? optionFor(select, value) : select.querySelector('option[data-sb-default]');
            var fixed = option && option.getAttribute('data-sb-params');
            if (fixed) {
                new URLSearchParams(fixed).forEach(function (v, k) { params.append(k, v); });
            } else if (value && select.getAttribute('data-sb-param')) {
                params.append(select.getAttribute('data-sb-param'), value);
            }
        });
        var ft = fullText(root);
        if (ft && ft.checked) params.set('searchIn', 'all');
        return params.toString();
    };

    /**
     * Count, and the menus a search answer fills (`facets`); null for a search
     * that failed. The density is applied again, since a page may draw its
     * results below the bar, after this script first ran.
     */
    WikiSearchBar.setResult = function (root, data) {
        applyDensity(root, root.getAttribute('data-density') === 'compact' ? 'compact' : 'comfortable');
        var total = data && typeof data.total === 'number' ? data.total : 0;
        var count = root.querySelector('[data-sb-count]');
        if (count) count.textContent = 'Count: ' + total.toLocaleString('en-US') + (data && data.capped ? '+' : '');
        var facets = (data && data.facets) || {};
        root.querySelectorAll('select[data-sb-facet]').forEach(function (select) {
            var items = facets[select.getAttribute('data-sb-facet')];
            if (!Array.isArray(items)) return;
            var keep = select.value;
            Array.prototype.slice.call(select.options).forEach(function (o) { if (o.value !== '') o.remove(); });
            items.forEach(function (item) {
                var o = select.ownerDocument.createElement('option');
                o.value = item.value;
                o.textContent = item.label;
                select.appendChild(o);
            });
            syncMenus(root);
            if (keep && !optionFor(select, keep)) select.value = '';
        });
    };

    function applyDensity(root, density) {
        root.setAttribute('data-density', density);
        root.querySelectorAll('[data-sb-density]').forEach(function (b) {
            var on = b.getAttribute('data-sb-density') === density;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        var selector = root.getAttribute('data-results');
        var target = selector ? root.ownerDocument.querySelector(selector) : null;
        if (target) target.classList.toggle('search-compact', density === 'compact');
    }

    /** A signed-in person's density goes to their preferences; a visitor's stays in the browser. */
    function saveDensity(root, density) {
        if (root.getAttribute('data-signed-in') === 'true' && typeof global.csrfFetch === 'function') {
            global.csrfFetch(root.getAttribute('data-density-url'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ density: density })
            }).catch(function () { /* the choice still holds on this page */ });
            return;
        }
        try { global.localStorage.setItem(DENSITY_KEY, density); } catch (e) { /* private mode */ }
    }

    /** Below 576 px the menus fold into one Filters button (Jim, 2026-11-07). */
    function wireLayout(root) {
        var button = root.querySelector('[data-sb-filters-btn]');
        var menus = root.querySelector('[data-sb-menus]');
        if (!button || !menus) return;
        var phone = typeof global.matchMedia === 'function' ? global.matchMedia('(max-width: 575.98px)') : null;
        var open = false;
        function layout() {
            var folded = Boolean(phone && phone.matches);
            button.hidden = !folded;
            menus.hidden = folded && !open;
            button.setAttribute('aria-expanded', folded && open ? 'true' : 'false');
        }
        button.addEventListener('click', function () { open = !open; layout(); });
        if (phone && typeof phone.addEventListener === 'function') phone.addEventListener('change', layout);
        layout();
    }

    /** Old bookmarks, read once: `types=page&searchIn=all` opens as `source:pages` with Full text on. */
    function readAddress(root) {
        var params = new URLSearchParams(global.location.search);
        var box = input(root);
        if (params.has('q')) box.value = params.get('q');
        var parsed = WikiSearchBar.parse(box.value, root);
        menusOf(root).forEach(function (select) {
            var key = select.getAttribute('data-sb-key');
            if (parsed.filters[key]) return;
            (select.getAttribute('data-sb-legacy') || '').split(' ').filter(Boolean).forEach(function (name) {
                var raw = params.get(name);
                if (!raw || parsed.filters[key]) return;
                var match = select.querySelector('option[data-sb-legacy-values]')
                    ? Array.prototype.find.call(select.options, function (o) {
                        return (o.getAttribute('data-sb-legacy-values') || '').split(' ').indexOf(raw.toLowerCase()) !== -1;
                    })
                    : null;
                if (match) parsed.filters[key] = match.value;
                else if (!select.hasAttribute('data-sb-fixed')) parsed.filters[key] = raw;
            });
        });
        box.value = WikiSearchBar.format(parsed.filters, parsed.text, root);
        var ft = fullText(root);
        if (ft && params.getAll('searchIn').some(function (s) { return s === 'all' || s === 'content'; })) ft.checked = true;
    }

    WikiSearchBar.enhance = function (root) {
        if (!root || root._sbWired) return;
        root._sbWired = true;
        var box = input(root);

        readAddress(root);
        syncMenus(root);
        writeAddress(root);

        box.addEventListener('input', function () {
            syncMenus(root);
            writeAddress(root);
            clearTimeout(root._sbTimer);
            root._sbTimer = setTimeout(function () { changed(root); }, TYPING_PAUSE_MS);
        });
        box.addEventListener('keydown', function (e) {
            if (e.key === 'Enter') changed(root);
        });
        root.querySelector('[data-sb-submit]').addEventListener('click', function () { changed(root); });
        root.querySelector('[data-sb-clear]').addEventListener('click', function () {
            box.value = '';
            syncMenus(root);
            writeAddress(root);
            changed(root);
        });
        menusOf(root).forEach(function (select) {
            select.addEventListener('change', function () {
                var parsed = WikiSearchBar.parse(box.value, root);
                var key = select.getAttribute('data-sb-key');
                if (select.value) parsed.filters[key] = select.value;
                else delete parsed.filters[key];
                box.value = WikiSearchBar.format(parsed.filters, parsed.text, root);
                syncMenus(root);
                writeAddress(root);
                changed(root);
            });
        });
        var ft = fullText(root);
        if (ft) ft.addEventListener('change', function () { writeAddress(root); changed(root); });

        var density = root.getAttribute('data-density') === 'compact' ? 'compact' : 'comfortable';
        if (root.getAttribute('data-signed-in') !== 'true') {
            try { if (global.localStorage.getItem(DENSITY_KEY) === 'compact') density = 'compact'; } catch (e) { /* private mode */ }
        }
        applyDensity(root, density);
        root.querySelectorAll('[data-sb-density]').forEach(function (b) {
            b.addEventListener('click', function () {
                var chosen = b.getAttribute('data-sb-density');
                applyDensity(root, chosen);
                saveDensity(root, chosen);
            });
        });

        wireLayout(root);
    };

    global.WikiSearchBar = WikiSearchBar;
    Array.prototype.forEach.call(global.document.querySelectorAll('[data-search-bar]'), WikiSearchBar.enhance);
})(typeof window !== 'undefined' ? window : this);
